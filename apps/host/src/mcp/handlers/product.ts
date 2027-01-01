import { runLiveAssignment } from "@opensteer/database";
import { sql } from "kysely";
import {
  agentGrantAccess,
  commandAgentStatus,
  idleTaskWork,
  isAbsoluteThreadFolder,
  newThreadFolder,
  normalizeThreadFolder,
  threadAccessModeAtMost,
  utf8Prefix,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  agentRequest,
  commandReceipt,
  questionResult,
  taskChangeReceipt,
  reachableRequestPage,
} from "../request-result.js";
import { continuationRequired } from "../request-hold.js";
import { readUntilSettled, whileWaiting } from "../request-wait.js";
import { requestPendingGuidance } from "@opensteer/shared/requestGuidance";
import {
  savedLoginAgentResult,
  cardAgentResult,
  chromeCookiesAgentResult,
} from "../../browser/agent-request-results.js";
import type { TabServicePort } from "../../tabs/ports.js";
type DelegationCall = ToolCall<"opensteer_task_delegate"> & {
  input: ToolCall<"opensteer_task_delegate">["input"] & {
    create?: true;
    groupId?: ToolCall<"opensteer_task_create">["input"]["groupId"];
  };
};
import { accessUnavailable } from "../../access/access-ask.js";
import { threadWaitMaxMs, waitTimedOutText, type AccessAskOf } from "@opensteer/agent-tools/tools";
import {
  readAgentThreadRecent,
  readAgentThreadActivity,
  encodeThreadHistoryCursor,
  isThreadHistoryCursor,
  readAssignmentResult,
  readConnectionChildResult,
  beginAssignmentResultWait,
  endAssignmentResultWait,
  withoutDatabaseOperationSignal,
  withDatabaseOperationSignal,
  readAgentRequest,
  AgentRequestResponderSchema,
  reachableNode,
  authorizePlaceSite,
} from "@opensteer/database";
import { activityItem, messageItem, taskItem, boundedThreadItems } from "../thread-items.js";
import { productToolOutput } from "../tool-output.js";
import { stripRefs } from "@opensteer/shared/stripRefs";
import { isDeepStrictEqual } from "node:util";
import { assertTaskFolderAccess, ThreadService, returnHint } from "../../threads/thread-service.js";
import {
  threadWaitEnding,
  ThreadWaitService,
  type ThreadWaitSnapshot,
} from "../../threads/thread-wait.js";
import { questionFields } from "./agent-person.js";
import type { TaskQuestionNotices } from "../../threads/task-question-notices.js";
import {
  lastPersonMessageInRun,
  readThreadWaitSnapshot,
  threadWaitStillQuiet,
} from "@opensteer/database";
import {
  admitExecution,
  admitExecutionComputer,
  admittedExecutionComputers,
  effectiveConnectionGrant,
  chatWaitingError,
  commandNotFoundMessage,
  commandSubject,
  connectionIsWaiting,
  stillReaches,
  storedProposal,
  withDatabaseTransaction,
} from "@opensteer/database";
import { assertThreadCaller } from "@opensteer/database";
import { runAuthorityScope, type RealtimeHub } from "@opensteer/orchestration";
import { AgentThreadStartSchema, type HostApiCommand } from "@opensteer/protocol";
import type { CommandEffectStatus } from "../../commands/command-effect.js";
import type { CommandAuthority, ObserveCommandEffect } from "../../commands/dispatch.js";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import { uncertainMutationMessage, uncertainMutationNext } from "../agent-tool-failure.js";
import type { Command } from "@opensteer/protocol/command-table";
import { CommandTools } from "./commands.js";
import {
  catalogDefaultModelSelection,
  chosenOn,
  isPlaceContentPart,
  zeroSequence,
  OpensteerError,
  hiddenTarget,
  refused,
  placeContentLabel,
  provisionalThreadTitle,
  threadTitleMaxLength,
  formatReferenceLink,
  RequestIdSchema,
  requestIsAgentAnswerable,
  type Request,
  type AssignmentSummary,
  compareSequence,
  ThreadIdSchema,
  MessageIdSchema,
  type DeploymentId,
  type DeviceId,
  type EnvironmentId,
  type UserId,
  type HarnessId,
  type Message,
  type Run,
  type ThreadId,
  type Thread,
} from "@opensteer/core";
import {
  reachesAccessTarget,
  type BrowserUsageCredit,
  type OpensteerStore,
  type RequestOriginInput,
} from "@opensteer/database";
import { TriggerScriptEventSchema } from "@opensteer/triggers";
import type { CommandService } from "@opensteer/orchestration";

import type { BrowserService } from "../../browser/browser-service.js";
import type { BrowserSourceService } from "../../browser/browser-source-service.js";
import type { SavedLoginService } from "../../browser/saved-logins.js";
import type { PlaceContextService } from "../../computer-use/place-context-service.js";
import type { ComputerUseService } from "../../computer-use/computer-use-service.js";

import type { DeviceNeedAsk } from "../../devices/device-need-ask.js";
import { delegationPlacement } from "../../agents/delegation-placement.js";
import { newTaskSelection } from "../../agents/new-task-selection.js";
import { aiAccountDiscovery } from "../ai-accounts.js";

import type { RunToolScope } from "../../agents/run-tool-tokens.js";
import {
  callerLineage,
  callerThread,
  taskTargetId,
  type AgentCaller,
  readsListedTasksOnly,
  connectionAuthorityForLineage,
} from "../agent-caller.js";
import type { ToolCall } from "./types.js";
import {
  sealRequestResponse,
  type RequestResponseVault,
} from "../../identity/request-response-vault.js";
import {
  assertMutableTarget,
  messageSource,
  callerContext,
  callerListScope,
  delegationOrigin,
  fingerprint,
  idempotencyKey,
  mutationAdmission,
  operationId,
  requireRun,
  runAdmission,
  threadCallerAuthority,
} from "../operations.js";

export interface AgentExecution {
  /** The Home's own environment: a connection's new task runs there. */
  homeEnvironmentFor(ownerId: UserId): Promise<EnvironmentId>;
}

const unknownEnvironment = "Selected execution environment does not exist";
const chooseExecutionNext = "See the current choices with opensteer_ai_account_list.";
const computerUnavailable = () => hiddenTarget("That computer is not available", "not_found");

function taskDetail(caller: AgentCaller, thread: Thread) {
  const { chat, folder, groupId, icon, color, listed, ...task } = thread;
  const plugin = caller.kind === "connection" && caller.agentConnection?.principalKind === "plugin";
  return {
    ...task,
    ...(groupId ? { groupId } : {}),
    ...(chat ? { chat } : {}),
    ...(plugin ? { folder, icon, color, listed } : {}),
    link: formatReferenceLink(thread.id, thread.title),
  };
}

type ProductAccessModeCheck = (
  environmentId: EnvironmentId,
  driverKind: HarnessId,
  accessMode: ThreadAccessMode,
) => void;

/**
 * A new task's access mode: its delegator's own, or one the delegator names at or below it.
 * Delegation narrows and never raises, so a helper can be handed less than the task that
 * started it holds.
 */
function delegatedAccessMode(
  caller: AgentCaller,
  requested: ThreadAccessMode | undefined,
): ThreadAccessMode {
  if (!requested) return caller.accessMode;
  if (!threadAccessModeAtMost(requested, caller.accessMode))
    throw forbidden("A delegated task's access mode cannot exceed this task's");
  return requested;
}

// A stopped caller, a revoked grant and a concealed target never get an earlier task snapshot.
function canReportPartial(error: unknown) {
  if (error instanceof OpensteerError)
    return (
      !["not_found", "forbidden", "unauthorized"].includes(error.code) &&
      (!error.reason ||
        ["asks-person", "request-settled", "person-declined", "outcome-unknown"].includes(
          error.reason,
        ))
    );
  return error instanceof Error && error.name !== "AbortError";
}

function unknownAfterEffect(error?: unknown): Error {
  if (error instanceof OperationOutcomeUnknown)
    return error.next
      ? error
      : new OperationOutcomeUnknown(
          error.message || uncertainMutationMessage,
          error.ending,
          uncertainMutationNext,
        );
  return new OperationOutcomeUnknown(uncertainMutationMessage, null, uncertainMutationNext);
}

// Delegations have their own admission transaction. A retiring session can ask for the
// receipt while the transaction's reply is still in flight, even after it committed.
async function delegationEffect<T>(
  observe: ObserveCommandEffect | undefined,
  type: "thread.start" | "thread.sendMessage" | "assignment.cancel" | "node.stop",
  send: () => Promise<T>,
): Promise<T> {
  let status: CommandEffectStatus = "unknown";
  observe?.(type, () => status);
  try {
    const result = await send();
    status = "done";
    return result;
  } catch (error) {
    if (error instanceof OpensteerError && error.reason !== "outcome-unknown") {
      status = "failed";
      throw error;
    }
    throw unknownAfterEffect(error);
  }
}

export class ProductToolHandlers {
  /** Home commands through the one door (rule 2, A3), set by the handler table that has it. */
  #door: CommandTools | undefined;
  useDoor(door: CommandTools): void {
    this.#door = door;
  }
  /**
   * A task write of an agent, as its table command through the one door: admitted for whoever
   * sends it, put to the person where the table says so, and run only by the door (A3).
   */
  #through<T>(
    caller: AgentCaller,
    command: Record<string, unknown>,
    act: (door: CommandAuthority) => Promise<T>,
    observeCommandEffect?: ObserveCommandEffect,
  ): Promise<T> {
    // Without the runtime's door (one with its Request service) it is the same door over this
    // store: the same admission, and an ask is refused rather than put to the person.
    this.#door ??= new CommandTools({
      database: this.#store.database,
      registry: {} as never,
      requests: () => undefined,
      administration: {} as never,
      secretDigestKey: Buffer.alloc(0),
    });
    return this.#door.through(
      caller,
      command as unknown as HostApiCommand,
      act,
      observeCommandEffect,
    );
  }
  async #readableTabPlaces<
    T extends { tabId: import("@opensteer/core").TabId; site: string | null },
  >(caller: AgentCaller, rows: readonly T[]): Promise<T[]> {
    const owner = caller.userId;
    const lineage = callerLineage(caller);
    // A selected grant reads only places in tabs its own lineage's tasks opened.
    const lineageId = selectedLineageId(caller);
    if (lineageId && rows.length) {
      const tabs = await this.#store.database
        .selectFrom("personalTabs")
        .leftJoin("threads", (join) =>
          join.on(sql<boolean>`threads.id = personal_tabs.opened_by->>'taskId'`),
        )
        .select(["personalTabs.id", "threads.originConnectionId"])
        .where("personalTabs.ownerId", "=", owner)
        .where(
          "personalTabs.id",
          "in",
          rows.map((row) => row.tabId),
        )
        .execute();
      const own = new Set(
        tabs.filter((tab) => tab.originConnectionId === lineageId).map((tab) => tab.id),
      );
      rows = rows.filter((row) => own.has(row.tabId));
    }
    // And only a place the grant reaches now: a page in a profile it still names.
    const grant = callerLineage(caller)?.grant;
    const visible = await Promise.all(
      rows.map(
        async (row) =>
          await this.#tabs?.get?.(owner, row.tabId).then(
            (tab) =>
              // Rule 1's place rule (P3, P9): a browser tab's place is read by a connection's work
              // only where it has a web origin; a Mac app window's or phone screen's is not a page.
              authorizePlaceSite(
                { agentConnection: lineage },
                { kind: tab.kind, site: row.site },
              ) &&
              (!grant ||
                (tab.kind === "page" && tab.profile
                  ? agentGrantAccess(grant, {
                      kind: "browser-profile",
                      profileId: tab.profile.profileId,
                    }) !== null
                  : grant.scope === "everything")),
            () => false,
          ),
      ),
    );
    return rows.filter((_, i) => visible[i]);
  }

  readonly #deploymentId: DeploymentId;
  readonly #threads: ThreadService;
  readonly #realtime: Pick<RealtimeHub, "observe" | "observeScopes" | "sendToUsers">;
  readonly #tabs: Pick<TabServicePort, "get"> | undefined;
  readonly #supportsLoginFill: (scope: RunToolScope) => boolean;
  readonly #browserSources: Pick<BrowserSourceService, "agentCopyChromeCookies">;
  readonly #savedLogins: Pick<SavedLoginService, "useSavedLogin" | "useCard">;
  readonly #needAsk: Pick<DeviceNeedAsk, "open" | "permission">;
  readonly #browser: Pick<
    BrowserService,
    | "createProfile"
    | "readablePlaces"
    | "drainRunPlaces"
    | "closeAgentSession"
    | "listAgentSessions"
    | "listAgentProfiles"
    | "openAgentSession"
    | "requestAccess"
  >;
  readonly #canRunHarness: (environmentId: EnvironmentId, driverKind: HarnessId) => boolean;
  readonly #assertAccessMode: ProductAccessModeCheck;
  readonly #commands: CommandService;
  readonly #requestResponseVault: RequestResponseVault | undefined;
  readonly #questionNotices: Pick<TaskQuestionNotices, "wait" | "isWaitingFor"> | undefined;
  readonly #execution: AgentExecution;
  readonly #isEnvironmentConnected: (environmentId: EnvironmentId) => boolean;
  readonly #takesWork: (environmentId: EnvironmentId) => boolean;
  /** Every task it reads, it reads as its caller (`readTask`), never as the person. */
  readonly #store: AgentToolStore;
  readonly #onBrowserUsage: ((credits: readonly BrowserUsageCredit[]) => void) | undefined;
  readonly #placeContext: Pick<PlaceContextService, "assertDelegated"> | undefined;

  constructor(options: {
    readonly deploymentId: DeploymentId;
    readonly threads: ThreadService;
    readonly realtime: Pick<RealtimeHub, "observe" | "observeScopes" | "sendToUsers">;
    readonly computerUse?: Pick<ComputerUseService, "sessionsForRunner" | "authorizeDisplay">;
    readonly tabs?: Pick<TabServicePort, "get">;
    readonly supportsLoginFill?: (scope: RunToolScope) => boolean;
    readonly browserSources: Pick<BrowserSourceService, "agentCopyChromeCookies">;
    readonly savedLogins: Pick<SavedLoginService, "useSavedLogin" | "useCard">;
    readonly needAsk: Pick<DeviceNeedAsk, "open" | "permission">;
    readonly browser: Pick<
      BrowserService,
      | "createProfile"
      | "readablePlaces"
      | "drainRunPlaces"
      | "closeAgentSession"
      | "listAgentSessions"
      | "listAgentProfiles"
      | "openAgentSession"
      | "requestAccess"
    >;
    readonly canRunHarness: (environmentId: EnvironmentId, driverKind: HarnessId) => boolean;
    /** Refuses a mode the engine there cannot keep (`assertAccessModeEnforceable`). */
    readonly assertAccessMode: ProductAccessModeCheck;
    readonly commands: CommandService;
    readonly requestResponseVault?: RequestResponseVault;
    readonly questionNotices?: Pick<TaskQuestionNotices, "wait" | "isWaitingFor">;
    readonly execution: AgentExecution;
    readonly isEnvironmentConnected: (environmentId: EnvironmentId) => boolean;
    /** Connected, or asleep and woken by the Home for the work it is given. */
    readonly takesWork: (environmentId: EnvironmentId) => boolean;
    readonly store: OpensteerStore;
    readonly onBrowserUsage?: (credits: readonly BrowserUsageCredit[]) => void;
    readonly placeContext?: Pick<PlaceContextService, "assertDelegated">;
  }) {
    this.#deploymentId = options.deploymentId;
    this.#threads = options.threads;
    this.#realtime = options.realtime;
    this.#tabs = options.tabs;
    this.#supportsLoginFill = options.supportsLoginFill ?? (() => false);
    this.#browserSources = options.browserSources;
    this.#savedLogins = options.savedLogins;
    this.#needAsk = options.needAsk;
    this.#browser = options.browser;
    this.#canRunHarness = options.canRunHarness;
    this.#assertAccessMode = options.assertAccessMode;
    this.#commands = options.commands;
    this.#requestResponseVault = options.requestResponseVault;
    this.#questionNotices = options.questionNotices;
    this.#execution = options.execution;
    this.#isEnvironmentConnected = options.isEnvironmentConnected;
    this.#takesWork = options.takesWork;
    this.#store = options.store;
    this.#placeContext = options.placeContext;
    this.#onBrowserUsage = options.onBrowserUsage;
  }

  async #readableMessages(
    caller: AgentCaller,
    messages: readonly Message[],
  ): Promise<readonly Message[]> {
    const parts = messages.flatMap((message) =>
      message.content
        .filter(isPlaceContentPart)
        .map((part) => ({ threadId: message.threadId, part })),
    );
    if (parts.length === 0) return messages;
    const [capabilities, readable] = await Promise.all([
      caller.kind === "run"
        ? this.#store.runPlaceCapabilities(caller.claims.runId)
        : ([] as readonly string[]),
      this.#browser.readablePlaces(caller.userId, parts, callerLineage(caller)?.grant),
    ]);
    const readableParts = new Set(readable.map(({ part }) => part));
    return messages.map((message) => ({
      ...message,
      content: message.content.map((part) => {
        if (!isPlaceContentPart(part)) return part;
        if (!readableParts.has(part)) return { type: "text" as const, text: "[Place unavailable]" };
        const capability =
          part.type === "browser-page" ? "browser-page-input-v1" : "native-place-input-v1";
        return capabilities.includes(capability)
          ? part
          : { type: "text" as const, text: placeContentLabel(part) };
      }),
    }));
  }
  async send_to_person({ caller, input, operationKey }: ToolCall<"send_to_person">) {
    const requestId = operationId(caller, operationKey, "send_to_person");
    if (caller.kind === "program") {
      const author = await this.#programMessageAuthor(caller);
      const result = await this.#store.publishProgramPersonMessage({
        ownerId: caller.userId,
        threadId: caller.anchor.id,
        requestId,
        message: input.message,
        author,
      });
      return {
        messageId: result.message.id,
        link: formatReferenceLink(result.message.id, "Message"),
      };
    }
    const result = await this.#commands.publishPersonMessage({
      admission: runAdmission(caller, "send_to_person", input, requestId),
      message: input.message,
    });
    return {
      messageId: result.message.id,
      link: formatReferenceLink(result.message.id, "Message"),
    };
  }

  async #programMessageAuthor(
    caller: Extract<AgentCaller, { kind: "program" }>,
  ): Promise<Extract<import("@opensteer/core").MessageAuthor, { kind: "trigger" | "watch" }>> {
    if (caller.program.kind === "watch") {
      const trigger = await this.#store.database
        .selectFrom("triggers")
        .select("name")
        .where("id", "=", caller.program.triggerId)
        .executeTakeFirst();
      return {
        kind: "watch",
        activationId: caller.program.activationId,
        displayName: trigger?.name ?? "Automation",
        revisionId: caller.program.revisionId,
        triggerId: caller.program.triggerId,
      };
    }
    const row = await this.#store.database
      .selectFrom("triggerOccurrences")
      .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
      .select(["triggers.id as triggerId", "triggers.name", "triggerOccurrences.event"])
      .where("triggerOccurrences.id", "=", caller.program.occurrenceId)
      .executeTakeFirstOrThrow();
    const parsed = TriggerScriptEventSchema.safeParse(row.event);
    return {
      kind: "trigger",
      displayName: row.name,
      occurrenceId: caller.program.occurrenceId,
      source: parsed.success ? parsed.data.source.kind : "manual",
      triggerId: row.triggerId,
    };
  }

  async ask_person({ caller, input, operationKey }: ToolCall<"ask_person">) {
    const activeCaller = caller.kind === "connection" ? requireRun(caller) : caller;
    const originatingThreadId = callerThread(activeCaller).id;
    const origin: RequestOriginInput =
      activeCaller.kind === "run"
        ? { originatingRunId: activeCaller.claims.runId, originatingThreadId }
        : activeCaller.program.kind === "trigger"
          ? { originatingOccurrenceId: activeCaller.program.occurrenceId, originatingThreadId }
          : {
              originatingWatchActivationId: activeCaller.program.activationId,
              originatingThreadId,
            };
    const created = await this.#store.requests.create({
      callId: operationId(caller, operationKey, "ask_person"),
      kind: "person.question",
      mode: "durable",
      ...origin,
      payload: { kind: "person.question" },
      presentation: {
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        fields: questionFields(input.questions, activeCaller.kind),
        kind: "form",
        title: input.title,
      },
      requestedBy: caller.userId,
      requiredActor: "requester",
      askedByAgent: true,
    });
    return questionResult(created.request, created.replayed, caller.kind === "program");
  }

  async opensteer_ai_account_list({ caller, input }: ToolCall<"opensteer_ai_account_list">) {
    const currentThread = caller.kind === "connection" ? undefined : callerThread(caller);
    // The accounts a task this caller starts can run with: on `computerId` when named (admitted
    // through the same rule as naming it to delegate), otherwise on its own task's computer, or
    // the Home's for a connection, which has no task.
    const environmentId = input.computerId
      ? await this.#resolveTargetComputer(caller, input.computerId)
      : (currentThread?.environmentId ?? (await this.#execution.homeEnvironmentFor(caller.userId)));
    if (!input.computerId && environmentId) await this.#admitComputer(caller, environmentId);
    const result = await aiAccountDiscovery({
      store: this.#store,
      userId: caller.userId,
      ...(currentThread ? { parent: currentThread } : {}),
      input,
      connected: this.#takesWork,
      canRun: this.#canRunHarness,
      ...(environmentId ? { environmentId } : {}),
    });
    return {
      ...result,
      accessCeiling: caller.accessMode,
      limits: {
        maxWaitMs: threadWaitMaxMs,
        taskDeadlineAt: null,
      },
    };
  }

  #readTaskWork(caller: AgentCaller, threadIds: readonly ThreadId[]) {
    const connectionAuthority = connectionAuthorityForLineage(caller);
    return this.#store.readAgentTaskWork(threadIds, {
      ownerId: caller.userId,
      ...lineageOption(caller),
      ...(connectionAuthority ? { connectionAuthority } : {}),
    });
  }

  async opensteer_task_list({ caller, input }: ToolCall<"opensteer_task_list">) {
    const claims = { requestedBy: caller.userId };

    const scope = callerListScope(caller);
    const parentThreadId = input.parentTaskId;
    if (parentThreadId) {
      const parent = await this.#store.readTask(parentThreadId, caller.userId);
      const lineageId = selectedLineageId(caller);
      // A foreign parent and an unknown one look the same to a selected grant.
      if (
        !parent ||
        (lineageId && (await this.#store.threadOrigins([parent.id])).get(parent.id) !== lineageId)
      )
        throw hiddenTarget("Parent task is unavailable");
    }
    const connectionAuthority = connectionAuthorityForLineage(caller);
    const plugin = readsListedTasksOnly(caller);
    const folder = input.folder ? normalizeThreadFolder(input.folder) : undefined;
    const page = await this.#store.agentThreadPageForOwner({
      omitTotal: true,
      ...(parentThreadId ? { parentThreadId } : {}),
      ...(input.cursor ? { before: input.cursor } : {}),
      // Reserve link and work bytes before the database chooses the page's cursor.
      maxBytes: 128 * 1_024 - input.limit * (6 * threadTitleMaxLength + 320),
      maxItems: input.limit,
      ownerId: claims.requestedBy,
      ...(input.query ? { query: input.query } : {}),
      ...(folder ? { folder } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.changedSince ? { changedSince: new Date(input.changedSince) } : {}),
      ...(input.done === undefined ? {} : { done: input.done }),
      ...(input.hasPendingRequests === undefined
        ? {}
        : { hasPendingRequests: input.hasPendingRequests }),
      ...(connectionAuthority ? { connectionAuthority } : {}),
      ...(caller.kind === "connection" && !plugin ? { omitPendingRequests: true } : {}),
      scope,
      // Under a task it can read, a plugin lists what is nested there.
      listedOnly: plugin && !parentThreadId,
      scopeId: caller.kind === "connection" ? caller.key : callerThread(caller).id,
    });
    const work = page.threads.length
      ? await this.#readTaskWork(
          caller,
          page.threads.map(({ id }) => id),
        )
      : undefined;
    const response = {
      threads: page.threads.map((summary) => ({
        assignmentId: summary.assignmentId,
        taskStatus: summary.taskStatus,
        environmentConnected: this.#isEnvironmentConnected(summary.environmentId),
        environmentId: summary.environmentId,
        id: summary.id,
        ...(plugin
          ? {
              accessMode: summary.accessMode,
              color: summary.color,
              createdAt: summary.createdAt,
              folder: summary.folder ?? undefined,
              icon: summary.icon ?? undefined,
            }
          : {}),
        ...(summary.groupId ? { groupId: summary.groupId } : {}),
        work: work?.get(summary.id) ?? idleTaskWork,
        link: formatReferenceLink(summary.id, summary.title ?? "Task"),
        parentThreadId: summary.parentThreadId,
        pendingRequests: summary.pendingRequests,
        status: summary.status,
        doneAt: summary.doneAt,
        doneBy: summary.doneBy,
        lastVisitedAt: summary.lastVisitedAt,
        title: summary.title,
        updatedAt: summary.updatedAt,
        ...(summary.newMessages === undefined
          ? {}
          : { newMessages: summary.newMessages, firstNewAt: summary.firstNewAt }),
        ...(summary.questionsAnswered === undefined
          ? {}
          : { questionsAnswered: summary.questionsAnswered }),
        ...(summary.questionsDismissed === undefined
          ? {}
          : { questionsDismissed: summary.questionsDismissed }),
      })),
      hasMore: page.window.hasMore,
      nextBefore: page.window.nextBefore,
    };

    return response;
  }

  /** A slow start alone does not prove a sign-in is missing. Never forward provider details. */
  async #taskStartHint(thread: Thread, status: Run["status"] | undefined) {
    if (status === "starting")
      return "The AI engine is still starting. If this continues, ask the person to check its connection in Settings → AI. Do not resend the message.";
    if (status !== "queued" || thread.inputQueuePaused) return undefined;
    const catalog = await this.#store.getHarnessCatalog(
      thread.environmentId,
      thread.harnessInstanceId,
    );
    if (catalog?.status === "authentication-required")
      return "Ask the person to sign in to this task's AI account in Settings → AI. The task starts automatically afterward.";
    if (catalog?.status === "preparing")
      return "The AI account is getting ready. The task starts automatically afterward.";
    return undefined;
  }

  async opensteer_task_read({
    caller,
    input,
  }: Omit<ToolCall<"opensteer_task_read">, "input"> & {
    input: ToolCall<"opensteer_task_read">["input"] & {
      subagentId?: import("@opensteer/core").ExecutionNodeId | undefined;
    };
  }) {
    if (input.subagentId) return this.#readSubagent(caller, input);
    const claims = { requestedBy: caller.userId };
    const threadId = taskTargetId(caller, input.taskId, "history");
    const thread = await this.#store.readTask(threadId, claims.requestedBy, lineageOption(caller));
    if (!thread) throw hiddenTarget("task is unavailable to this user");

    const connectionAuthority = connectionAuthorityForLineage(caller);
    const recent = await readAgentThreadRecent(this.#store.database, {
      threadId: thread.id,
      ownerId: caller.userId,
      runLimit: input.runLimit,
      ...(connectionAuthority ? { connectionAuthority } : {}),
    });
    if (!recent) throw hiddenTarget("task is unavailable to this user");
    const readable = await this.#readableTabPlaces(caller, recent.places);
    const recentPlaces: typeof recent.places = [];
    for (const { runId, tabId, title, site } of readable) {
      if (recentPlaces.some((place) => place.tabId === tabId)) continue;
      recentPlaces.push({ runId, tabId, title, site });
      if (recentPlaces.length === 10) break;
    }
    const reachedPending: Request[] = [];
    for (const request of recent.pendingRequests ?? [])
      if (await this.#reaches(caller, request)) reachedPending.push(request);
    const pendingRequests = boundedThreadItems(
      reachedPending.map((request) => agentRequest(request, "list")),
      64 * 1024,
    );
    const work = await this.#readTaskWork(caller, [thread.id]);
    const next = this.#isEnvironmentConnected(thread.environmentId)
      ? await this.#taskStartHint(thread, recent.runs[0]?.status)
      : undefined;
    const context = {
      ...(next ? { next } : {}),
      thread: {
        ...taskDetail(caller, thread),
        work: work.get(thread.id) ?? idleTaskWork,
        ...(connectionAuthority && recent.pendingRequestCount !== undefined
          ? { pendingRequests: recent.pendingRequestCount }
          : {}),
      },
      recentRuns: recent.runs.map(({ modelSelection, ...run }) => ({
        ...run,
        link: formatReferenceLink(run.runId, `Run · ${thread.title}`),
        modelId: modelSelection.modelId,
      })),
      recentPlaces,
      ...(pendingRequests.length ? { pendingRequests } : {}),
      ...(pendingRequests.length < reachedPending.length ||
      (recent.pendingRequestCount ?? thread.pendingRequests) > recent.pendingRequests.length
        ? { pendingRequestsTruncated: true }
        : {}),
    };
    if (input.itemId ? !MessageIdSchema.safeParse(input.itemId).success : input.view === "activity")
      return { ...context, ...(await this.#activity(caller, thread.id, input)) };
    if (
      !input.query &&
      !input.aroundMessageId &&
      !input.itemId &&
      !(input.cursor && isThreadHistoryCursor(input.cursor))
    )
      return { ...context, ...(await this.#activity(caller, thread.id, input, undefined, true)) };
    let page;
    try {
      page = await this.#store.threadMessagePageForOwner({
        threadId: thread.id,
        ownerId: caller.userId,
        maxItems: input.itemId ? 1 : input.limit,
        ...(input.query ? { query: input.query } : {}),
        ...(input.cursor ? { before: input.cursor } : {}),
        ...(input.itemId
          ? { aroundMessageId: MessageIdSchema.parse(input.itemId) }
          : input.aroundMessageId
            ? { aroundMessageId: input.aroundMessageId }
            : {}),
      });
    } catch (error) {
      if (input.itemId) throw hiddenTarget("Item is unavailable in this task");
      throw error;
    }
    if (!page) throw hiddenTarget("task is unavailable to this user");
    const messages = [...(await this.#readableMessages(caller, page.messages))].sort((a, b) =>
      compareSequence(b.sequence, a.sequence),
    );
    const items = boundedThreadItems(
      messages.map((m) => messageItem(m, input.maxCharsPerItem, input.textOffset)),
    );
    if (input.itemId && !items.length) throw hiddenTarget("Item is unavailable in this task");
    const hasMore = items.length < messages.length || page.window.hasMore;
    return {
      ...context,
      items,
      hasMore,
      nextBefore:
        hasMore && items.length
          ? encodeThreadHistoryCursor(thread.id, messages[items.length - 1]!.sequence, input.query)
          : null,
    };
  }

  async #readSubagent(
    caller: AgentCaller,
    input: ToolCall<"opensteer_task_read">["input"] & {
      subagentId?: import("@opensteer/core").ExecutionNodeId | undefined;
    },
  ) {
    const missing = () => hiddenTarget("Subagent is unavailable");
    const node = await reachableNode(
      this.#store.database,
      input.subagentId!,
      caller.userId,
      selectedLineageId(caller),
    );
    if (!node) throw missing();
    const connectionAuthority = connectionAuthorityForLineage(caller);
    const thread = await this.#store.readTask(
      node.threadId,
      caller.userId,
      connectionAuthority ? { connectionAuthority } : undefined,
    );
    if (!thread) throw missing();
    const { node: subagent, ...activity } = await this.#activity(caller, thread.id, input, node.id);
    return {
      thread: taskDetail(caller, thread),
      subagent,
      recentRuns: [],
      recentPlaces: [],
      ...activity,
    };
  }

  async #activity(
    caller: AgentCaller,
    threadId: Thread["id"],
    input: ToolCall<"opensteer_task_read">["input"],
    nodeId?: import("@opensteer/core").ExecutionNodeId,
    messagesOnly?: boolean,
  ) {
    const connectionAuthority = connectionAuthorityForLineage(caller);
    const page = await readAgentThreadActivity(this.#store.database, {
      threadId,
      ownerId: caller.userId,
      limit: input.itemId ? 1 : input.limit,
      ...(connectionAuthority ? { connectionAuthority } : {}),
      ...(nodeId
        ? { nodeId, messagesOnly: input.view !== "activity" && !input.itemId }
        : messagesOnly
          ? { messagesOnly: true }
          : {}),
      ...(input.cursor ? { before: input.cursor } : {}),
      ...(input.aroundMessageId ? { aroundMessageId: input.aroundMessageId } : {}),
      ...(input.itemId ? { itemId: input.itemId } : {}),
    });
    if (!page)
      throw hiddenTarget(nodeId ? "Subagent is unavailable" : "task is unavailable to this user");
    if (input.itemId && !page.items.some(({ id }) => id === input.itemId))
      throw hiddenTarget(
        nodeId ? "Item is unavailable in this subagent" : "Item is unavailable in this task",
      );
    const machineOf = (item: (typeof page.items)[number]) =>
      item.type === "tool.started" || item.type === "tool.completed"
        ? (item.integration?.computerApp?.runnerId ?? item.integration?.phone?.runnerId)
        : undefined;
    const machineIds = page.items.flatMap((item) => machineOf(item) ?? []);
    const [places, owners, messages] = await Promise.all([
      this.#readableTabPlaces(
        caller,
        page.items.flatMap((item) =>
          item.type === "place.entered"
            ? [{ id: item.id, tabId: item.place.tabId, site: item.place.site }]
            : [],
        ),
      ),
      machineIds.length
        ? this.#store.effectiveDeviceOwners(machineIds)
        : Promise.resolve(new Map()),
      this.#readableMessages(
        caller,
        page.items.flatMap((item) => (item.type === "message" ? [item.message] : [])),
      ),
    ]);
    const readablePlaces = new Set(places.map((place) => place.id));
    const readableMessages = new Map(messages.map((message) => [message.id, message]));
    const mapped = page.items.flatMap<{
      item: (typeof page.items)[number];
      view: ReturnType<typeof activityItem>;
    }>((item) => {
      if (item.type === "message") {
        const message = readableMessages.get(item.message.id);
        return message
          ? [
              {
                item,
                view: messageItem(message, input.maxCharsPerItem, input.textOffset),
              },
            ]
          : [];
      }
      const machineId = machineOf(item);
      if (machineId && owners.get(machineId)?.effectiveOwner !== caller.userId) return [];
      if (item.type === "place.entered" && !readablePlaces.has(item.id)) return [];
      return [
        {
          item,
          view: activityItem(item, {
            named: !!input.itemId,
            maxChars: input.maxCharsPerItem,
            offset: input.textOffset,
          }),
        },
      ];
    });
    let listed = mapped;
    let items = boundedThreadItems(listed.map(({ view }) => view));
    // The message asked about keeps its place: the newest items give way to it.
    const { aroundMessageId } = input;
    while (
      aroundMessageId &&
      listed.length &&
      !items.some(({ itemId }) => itemId === aroundMessageId)
    ) {
      listed = listed.slice(1);
      items = boundedThreadItems(listed.map(({ view }) => view));
    }
    if (aroundMessageId && !items.length)
      throw new OpensteerError({
        code: "not_found",
        message: "Message is unavailable in this conversation",
      });
    if (input.itemId && !items.length)
      throw hiddenTarget(
        nodeId ? "Item is unavailable in this subagent" : "Item is unavailable in this task",
      );
    const trimmed = items.length < listed.length;
    const last = listed[items.length - 1]?.item;
    return {
      ...(nodeId ? { node: page.node } : {}),
      items,
      hasMore: trimmed || page.hasMore,
      nextBefore:
        trimmed && last
          ? page.encodeCursor({ beforeId: last.id, beforePosition: last.position })
          : page.nextBefore,
    };
  }

  async opensteer_task_interrupt({
    caller,
    input,
    operationKey,
    observeCommandEffect,
  }: ToolCall<"opensteer_task_interrupt">) {
    const threadId = taskTargetId(caller, input.taskId);
    const thread = await this.#threads.assertTarget(caller, threadId);
    const interruptKey = idempotencyKey(
      caller,
      operationId(caller, operationKey, "opensteer_task_interrupt"),
      "interrupt",
    );
    const earlierInterrupt = await this.#store.database
      .selectFrom("commands")
      .select("runId")
      .where("requestedBy", "=", caller.userId)
      .where("idempotencyKey", "=", interruptKey)
      .where("type", "=", "run.interrupt")
      .executeTakeFirst();
    const link = formatReferenceLink(threadId, thread.title);
    if (earlierInterrupt?.runId || thread.purpose === "voice") {
      const runId =
        earlierInterrupt?.runId ??
        (
          await this.#store.database
            .selectFrom("runs")
            .select("id")
            .where("threadId", "=", threadId)
            .where("status", "in", ["queued", "starting", "running", "waiting"])
            .orderBy("runOrdinal", "asc")
            .limit(1)
            .executeTakeFirst()
        )?.id;
      if (runId) {
        const command = {
          type: "run.interrupt",
          threadId,
          runId,
          idempotencyKey: interruptKey,
        } as const;
        await this.#through(
          caller,
          command,
          (door) => this.#threads.interrupt(caller, command, door),
          observeCommandEffect,
        );
      }
      return {
        interruptedRunId: runId ?? null,
        link,
        scope: "run" as const,
        next: runId ? "Stop requested for this Run only." : "No active Run was found.",
      };
    }

    const command = { type: "thread.stop", threadId, idempotencyKey: interruptKey } as const;
    const {
      interruptedRunIds: targeted,
      unconfirmedRunIds,
      stopRequested,
    } = await this.#through(
      caller,
      command,
      (door) => this.#threads.stopTask(caller, command, door),
      observeCommandEffect,
    );
    const interruptedRunIds = targeted.filter((id) => !unconfirmedRunIds?.includes(id));
    // The task's own Run, never a descendant's: an idle parent's Stop reaches only its children.
    const rootRun = interruptedRunIds.length
      ? await this.#store.database
          .selectFrom("runs")
          .select("id")
          .where("threadId", "=", threadId)
          .where("id", "in", interruptedRunIds)
          .executeTakeFirst()
      : undefined;
    return {
      interruptedRunId: rootRun?.id ?? null,
      scope: "task-and-delegations" as const,
      // A replay describes the original stop, even if someone has since resumed the queue.
      queuePaused: true,
      next: [
        stopRequested ? "A stop was requested. Some Runs may still be ending." : "",
        unconfirmedRunIds?.length
          ? "Stop is unconfirmed for the listed unconfirmedRunIds. They may still be running."
          : "",
        "The queue is on hold until it is resumed or the person writes to the task. Held messages then go first.",
        "opensteer_task_resume releases the hold.",
      ]
        .filter(Boolean)
        .join(" "),
      ...(interruptedRunIds.length ? { interruptedRunIds } : {}),
      ...(unconfirmedRunIds ? { unconfirmedRunIds } : {}),
      link,
    };
  }

  async opensteer_task_update({
    caller,
    input,
    operationKey,
    observeCommandEffect,
  }: ToolCall<"opensteer_task_update">) {
    if (input.title !== undefined && input.done !== undefined) {
      // Retirement can read this between the two commands, even before Done is admitted.
      // The rename alone can never settle the combined change.
      let done: Parameters<ObserveCommandEffect>[1] | undefined;
      const renamed = await this.#updateTask({
        caller,
        input: { taskId: input.taskId, title: input.title },
        operationKey: operationKey + ":title",
        observeCommandEffect: (_, title) => {
          observeCommandEffect?.("thread.done.set", async () => {
            const first = await title();
            if (first !== "done") return first;
            return (await done?.()) === "done" ? "done" : "unknown";
          });
        },
      });
      try {
        return await this.#updateTask({
          caller,
          input,
          operationKey,
          observeCommandEffect: (_, read) => {
            done = read;
          },
        });
      } catch (error) {
        if (!canReportPartial(error)) throw unknownAfterEffect(error);
        const decision = taskChangeReceipt(error);
        return {
          ...renamed,
          status: "partial" as const,
          threadId: taskTargetId(caller, input.taskId),
          applied: ["title"],
          remaining: ["done"],
          ...(decision
            ? {
                requestId: decision.requestId,
                requestLink: decision.link,
                waitingFor: decision.waitingFor,
                next: "Title saved. Done is pending. " + decision.next,
              }
            : {
                next: "Title saved. Done was not confirmed. Check Done with opensteer_task_read before retrying.",
              }),
        };
      }
    }
    return this.#updateTask({
      caller,
      input,
      operationKey,
      ...(observeCommandEffect ? { observeCommandEffect } : {}),
    });
  }

  async #updateTask({
    caller,
    input,
    operationKey,
    observeCommandEffect,
  }: ToolCall<"opensteer_task_update">) {
    const action: "rename" | "done" | "reopen" =
      input.done === undefined ? "rename" : input.done ? "done" : "reopen";
    const threadId = taskTargetId(caller, input.taskId);
    if (caller.kind !== "run") {
      const shared = {
        threadId,
        idempotencyKey: idempotencyKey(
          caller,
          operationId(caller, operationKey, "opensteer_task_update"),
          "thread.write",
        ),
      };
      const write =
        action === "rename"
          ? { ...shared, action: "rename" as const, title: input.title! }
          : { ...shared, action: action };
      const result = await this.#through(
        caller,
        action === "rename"
          ? { type: "thread.rename", ...shared, title: input.title! }
          : { type: "thread.done.set", ...shared, done: action === "done" },
        (door) => this.#threads.write(caller, write, door),
        observeCommandEffect,
      );
      return {
        title: result.thread.title,
        link: formatReferenceLink(result.thread.id, result.thread.title),
        doneAt: result.thread.doneAt,
        doneWhenRunEnds: result.doneWhenRunEnds,
      };
    }
    const claims = requireRun(caller).claims;
    const requestId = operationId(caller, operationKey, "opensteer_task_update");

    const write = { ...input, action };
    const target = await this.#store.readTask(threadId, caller.userId);
    if (!target) throw hiddenTarget("task is unavailable");
    assertMutableTarget(caller, target);
    const command = {
      threadId,
      requestedBy: claims.requestedBy,
      actorRunId: claims.runId,
      idempotencyKey: idempotencyKey(caller, requestId, "thread.write"),
    };
    const tableCommand = {
      threadId,
      idempotencyKey: command.idempotencyKey,
      ...(write.action === "rename"
        ? { type: "thread.rename", title: write.title! }
        : { type: "thread.done.set", done: write.action === "done" }),
    };
    const admitted = (door: CommandAuthority) => ({
      ...runAdmission(caller, "opensteer_task_update", input, requestId, [threadId]),
      // Again at commit only under a connection, where its grant can change (A3, rule 7).
      ...(door.identity.admit && callerLineage(caller)
        ? { commandAdmit: door.identity.admit }
        : {}),
    });
    if (write.action === "done" || write.action === "reopen") {
      const result = await this.#through(
        caller,
        tableCommand,
        (door) =>
          this.#commands.setThreadDone({
            ...command,
            done: write.action === "done",
            admission: admitted(door),
          }),
        observeCommandEffect,
      );
      return {
        title: result.thread.title,
        link: formatReferenceLink(result.thread.id, result.thread.title),
        doneAt: result.thread.doneAt,
        doneWhenRunEnds: result.doneWhenRunEnds,
      };
    }
    const result = await this.#through(
      caller,
      tableCommand,
      (door) =>
        this.#commands.renameThread({
          ...command,
          admission: admitted(door),
          title: write.title!,
        }),
      observeCommandEffect,
    );
    return {
      title: result.thread.title,
      link: formatReferenceLink(result.thread.id, result.thread.title),
      doneAt: result.thread.doneAt,
      doneWhenRunEnds: false,
    };
  }

  // An assignment ID is not a task target field. Check both ends of the
  // delegation before reading a result or acting on it for a selected grant.
  async #visibleAssignment(
    caller: AgentCaller,
    assignmentId: import("@opensteer/core").AssignmentId,
  ) {
    const assignment = await this.#store.getAssignmentForOwner({
      assignmentId,
      ownerId: caller.userId,
    });
    if (assignment && selectedLineageId(caller)) {
      for (const id of [assignment.parentThreadId, assignment.workerThreadId]) {
        if (!(await this.#store.readTask(id, caller.userId, lineageOption(caller)))) return null;
      }
    }
    return assignment;
  }
  async assignmentTargets({
    caller,
    input,
  }: Omit<ToolCall<"opensteer_delegation_cancel">, "input"> & {
    input: {
      delegationId?: import("@opensteer/core").AssignmentId | undefined;
      subagentId?: import("@opensteer/core").ExecutionNodeId | undefined;
    };
  }) {
    if (input.subagentId) {
      const node = await reachableNode(
        this.#store.database,
        input.subagentId,
        caller.userId,
        selectedLineageId(caller),
      );
      if (!node) throw hiddenTarget("Subagent is unavailable");
      return [node.threadId];
    }
    const assignment = await this.#visibleAssignment(caller, input.delegationId!);
    // The same refusal as a delegation whose task lies outside the caller's lineage.
    if (!assignment) throw hiddenTarget("Task is unavailable");
    return [assignment.workerThreadId];
  }
  async opensteer_delegation_cancel({
    caller,
    input,
    operationKey,
    observeCommandEffect,
  }: Omit<ToolCall<"opensteer_delegation_cancel">, "input"> & {
    input: {
      delegationId?: import("@opensteer/core").AssignmentId | undefined;
      subagentId?: import("@opensteer/core").ExecutionNodeId | undefined;
    };
  }) {
    const requestId = operationId(caller, operationKey, "opensteer_delegation_cancel");
    if (input.subagentId) {
      const claims = requireRun(caller).claims;
      const node = await reachableNode(
        this.#store.database,
        input.subagentId,
        caller.userId,
        selectedLineageId(caller),
      );
      if (!node) throw hiddenTarget("Subagent is unavailable");
      if (node.runId !== claims.runId)
        throw forbidden("Only this Run's agent may stop its subagents");
      await delegationEffect(observeCommandEffect, "node.stop", () =>
        this.#commands.stopNode({
          nodeId: node.id,
          runId: node.runId,
          threadId: node.threadId,
          requestedBy: caller.userId,
          authority: threadCallerAuthority(caller),
          idempotencyKey: idempotencyKey(caller, requestId, "node.stop"),
        }),
      );
      return { subagentId: node.id, status: "stopping" as const };
    }
    if (caller.kind === "connection") requireRun(caller);

    const assignment = await this.#visibleAssignment(caller, input.delegationId!);
    if (!assignment) throw hiddenTarget("delegation is unavailable");
    const target = await this.#store.readTask(assignment.workerThreadId, caller.userId);
    if (!target) throw hiddenTarget("task is unavailable");
    assertMutableTarget(caller, target);
    const cancelled = await delegationEffect(observeCommandEffect, "assignment.cancel", () =>
      this.#commands.cancelAssignment({
        assignmentId: input.delegationId!,
        requestedBy: caller.userId,
        ...(caller.kind === "run"
          ? {
              actorRunId: caller.claims.runId,
              admission: runAdmission(caller, "opensteer_delegation_cancel", input, requestId, [
                assignment.workerThreadId,
              ]),
            }
          : {}),
        idempotencyKey: idempotencyKey(caller, requestId, "assignment.cancel"),
      }),
    );
    const task = await this.#taskAfterEffect(caller, cancelled.assignment);
    return assignment.status !== "open"
      ? { ...task, next: "The delegation had already settled." }
      : task;
  }

  async #taskAfterEffect(caller: AgentCaller, summary: AssignmentSummary) {
    const connectionAuthority = connectionAuthorityForLineage(caller);
    const assignment = await this.#store
      .getAssignmentForOwner({
        assignmentId: summary.id,
        ownerId: caller.userId,
        ...(connectionAuthority ? { connectionAuthority } : {}),
      })
      .catch((error: unknown) => {
        throw unknownAfterEffect(error);
      });
    if (!assignment) throw unknownAfterEffect();
    return taskItem(
      assignment.pendingRequests === undefined
        ? summary
        : {
            ...summary,
            workerThread: { ...summary.workerThread, pendingRequests: assignment.pendingRequests },
          },
      assignment.resultText,
    );
  }
  async opensteer_delegation_status({ caller, input }: ToolCall<"opensteer_delegation_status">) {
    const assignment = await this.#visibleAssignment(caller, input.delegationId);
    // One refusal for a missing delegation and one outside the caller's lineage.
    if (!assignment) throw hiddenTarget("Task is unavailable");
    const worker = await this.#store.readTask(assignment.workerThreadId, caller.userId);
    if (!worker) throw hiddenTarget("Task is unavailable");

    const connectionAuthority = connectionAuthorityForLineage(caller);
    const read = await readAssignmentResult(this.#store.database, {
      assignmentId: input.delegationId,
      authority: threadCallerAuthority(caller),
      ...(connectionAuthority ? { connectionAuthority } : {}),
    });
    return taskItem(read.assignment, read.result);
  }

  /**
   * An agent's answer to a Request it may answer (an engine's question its own Run asked), as
   * the door admitted it: admitted again where the answer is recorded (A3). A Request only the
   * person answers is refused here; the door already asked the person about those.
   */
  async answerRequest(
    caller: AgentCaller,
    command: Command<"request.respond">,
    door: CommandAuthority,
  ): Promise<{ readonly type: "request.respond" }> {
    if (caller.kind === "connection") requireRun(caller);
    const { request } = await this.#visibleRequest(caller, command.requestId);
    if (!requestIsAgentAnswerable(request))
      throw forbidden(
        "Only the person may answer this Request.",
        "Read its status with opensteer_request_read.",
      );
    if (!this.#requestResponseVault) throw conflict("Request answers are unavailable on this Host");
    const threadId = request.originatingThreadId;
    if (!request.originatingRunId || !threadId) throw conflict("This Request has no waiting Run");
    const parsedResponder = AgentRequestResponderSchema.parse({
      authority: threadCallerAuthority(caller),
      expectedRevision: command.expectedRevision,
    });
    const agentResponder = {
      ...parsedResponder,
      authority: {
        ...parsedResponder.authority,
        ...(door.identity.admit && callerLineage(caller) ? { admit: door.identity.admit } : {}),
      },
    };
    const sealedResponse = await sealRequestResponse(this.#requestResponseVault, command.response, {
      requestId: request.id,
      runId: request.originatingRunId,
      threadId,
    });
    await this.#commands.sendControl({
      type: "request.respond",
      requestId: request.id,
      expectedRevision: agentResponder.expectedRevision,
      response: command.response,
      sealedResponse,
      requestedBy: caller.userId,
      runId: request.originatingRunId,
      threadId,
      idempotencyKey: command.idempotencyKey,
      agentResponder,
    });
    return { type: "request.respond" };
  }
  async opensteer_request_answer({
    caller,
    input,
    operationKey,
    signal,
    observeCommandEffect,
    checkLive,
    liveCaller,
    delivery,
  }: Omit<ToolCall<"opensteer_request_answer">, "input"> & {
    input: {
      action: "list" | "read" | "respond";
      waitMs?: number | undefined;
      requestId?: import("@opensteer/core").RequestId;
      response?: import("@opensteer/core").RequestResponse;
      expectedRevision?: string;
      cursor?: string | undefined;
      limit: number;
      status?: "pending" | "all";
      taskId?: ThreadId | undefined;
    };
  }) {
    if (input.action === "respond") {
      if (caller.kind === "connection") requireRun(caller);
      const respond = {
        type: "request.respond" as const,
        requestId: input.requestId!,
        response: input.response!,
        ...(input.expectedRevision ? { expectedRevision: input.expectedRevision } : {}),
        idempotencyKey: idempotencyKey(
          caller,
          operationId(caller, operationKey, "opensteer_request_answer"),
          "respond",
        ),
      };
      await this.#through(
        caller,
        respond,
        (door) => this.answerRequest(caller, respond, door),
        observeCommandEffect,
      );
      const { request, revision } = await this.#visibleRequest(caller, respond.requestId).catch(
        (error: unknown) => {
          throw unknownAfterEffect(error);
        },
      );
      return {
        request: { ...agentRequest(request, "full", callerLineage(caller)?.grant), revision },
        next: "Answer recorded.",
      };
    }
    if (input.action === "read") {
      const id = input.requestId!;
      const readCurrent = async () => {
        if (liveCaller) caller = await liveCaller();
        else await checkLive?.();
        return this.#visibleRequest(caller, id);
      };
      let checkedReceipt = false;
      const { request, revision } = await readUntilSettled({
        signal,
        waitMs: input.waitMs,
        subscribe: (wake) =>
          this.#realtime.observeScopes(
            [
              "requests",
              caller.kind === "run" ? runAuthorityScope(caller.claims.runId) : "authority",
            ],
            wake,
          ),
        read: async () => {
          const current = await readCurrent();
          // An approved command can outlive its receipt write. Recover the
          // attempt once, leaving a live execution to publish its own result.
          if (
            !checkedReceipt &&
            this.#door &&
            current.request.command?.outcome?.status === "running"
          ) {
            checkedReceipt = true;
            await this.#door.reconcileRequest(id);
            return readCurrent();
          }
          return current;
        },
        pending: ({ request }) =>
          request.status === "pending" ||
          Boolean(request.command && commandAgentStatus(request) === "approved-running"),
      });
      const waiting =
        request.status === "pending" ||
        Boolean(request.command && commandAgentStatus(request) === "approved-running");
      const own =
        caller.kind === "connection"
          ? request.originatingConnectionId === caller.connectionId
          : request.originatingThreadId === callerThread(caller).id &&
            (request.command?.proposer.connectionId ?? null) ===
              (caller.agentConnection?.agentConnectionId ?? null);
      const receipt = own && request.command ? commandReceipt(request) : undefined;
      const view = agentRequest(request, "full", callerLineage(caller)?.grant);
      const question = "question" in view ? view.question : undefined;
      const answered =
        request.status === "declined" ||
        receipt ||
        ("profile" in view && view.profile) ||
        (question && question.outcome !== "pending" && !question.truncated);
      if (
        delivery &&
        input.waitMs &&
        !waiting &&
        answered &&
        caller.kind === "run" &&
        request.originatingRunId === caller.claims.runId &&
        request.command?.resumeTask !== false &&
        !continuationRequired(request)
      ) {
        const { claims } = caller;
        delivery.claim = async () => {
          signal?.throwIfAborted();
          const state = await this.#store.requests.markToolDelivered(request.id, claims, {
            revision,
            signal,
          });
          if (state === "refused") await checkLive?.();
          return state === "delivered";
        };
      }
      return {
        ...(input.waitMs ? { timedOut: waiting } : {}),
        ...(waiting
          ? {
              next:
                request.status !== "pending"
                  ? "Approved. Execution is still running. Use waitMs on this Request to wait for the outcome."
                  : requestIsAgentAnswerable(request)
                    ? "The engine is waiting for an answer."
                    : "The Request awaits the person in Opensteer. Use waitMs on this Request to wait.",
            }
          : {}),
        request: {
          ...view,
          ...(receipt?.status === "answered" ? { outcome: receipt.outcome } : {}),
          revision,
          ...(requestIsAgentAnswerable(request) ? { presentation: request.presentation } : {}),
        },
      };
    }
    const scope = callerListScope(caller);
    const connectionAuthority = connectionAuthorityForLineage(caller);
    if (input.taskId) {
      const target = await this.#store.readTask(input.taskId, caller.userId, lineageOption(caller));
      if (!target) throw hiddenTarget("Task is unavailable");
    }
    const page = await reachableRequestPage(
      (before, limit) =>
        this.#store.requests.agentPage({
          ownerId: caller.userId,
          scope,
          scopeId: caller.kind === "connection" ? caller.key : callerThread(caller).id,
          ...(connectionAuthority ? { connectionAuthority } : {}),
          ...(input.taskId ? { originatingThreadId: input.taskId } : {}),
          ...(input.status ? { status: input.status } : {}),
          ...(before ? { before } : {}),
          limit,
        }),
      callerLineage(caller) ? (request) => this.#reaches(caller, request) : undefined,
      input.cursor,
      input.limit,
    );
    // A plugin's own asks come from its connection, in no task: it reads them as its own.
    const pluginConnectionId =
      caller.kind === "connection" && caller.agentConnection?.principalKind === "plugin"
        ? caller.connectionId
        : undefined;
    const projected = page.requests.map((request) => ({
      ...agentRequest(request, "list"),
      ...(pluginConnectionId && request.originatingConnectionId === pluginConnectionId
        ? { connectionId: pluginConnectionId }
        : {}),
    }));
    return {
      requests: projected,
      window: {
        itemCount: projected.length,
        hasMore: page.nextBefore !== null,
        nextBefore: page.nextBefore,
        ...("totalItems" in page ? { totalItems: page.totalItems } : {}),
        byteCount: Buffer.byteLength(JSON.stringify(productToolOutput(projected)), "utf8"),
      },
    };
  }

  /**
   * Whether this caller may see a Request at all: always, but for a command proposal read under
   * a connection's grant only while it still reaches what the command governs now (rule 5).
   */
  async #reaches(caller: AgentCaller, request: Request): Promise<boolean> {
    if (!request.command || !callerLineage(caller)) return true;
    const command = storedProposal(request.command);
    return command
      ? stillReaches(this.#store.database, caller.userId, commandSubject(caller.key), command)
      : false;
  }

  async #visibleRequest(caller: AgentCaller, id: Request["id"]) {
    try {
      const current = await readAgentRequest(
        this.#store.database,
        threadCallerAuthority(caller),
        id,
      );
      if (await this.#reaches(caller, current.request)) return current;
    } catch (error) {
      if (
        !callerLineage(caller) ||
        !(error instanceof OpensteerError) ||
        (error.code !== "forbidden" && error.code !== "not_found") ||
        error.reason
      )
        throw error;
    }
    throw hiddenTarget(commandNotFoundMessage, "not_found");
  }

  async opensteer_request_withdraw({ caller, input }: ToolCall<"opensteer_request_withdraw">) {
    if (caller.kind === "connection") requireRun(caller);
    const claims = callerContext(caller);

    if (callerLineage(caller)) await this.#visibleRequest(caller, input.requestId);
    const withdrawn = await this.#store.requests.withdraw({
      requestId: input.requestId,
      threadId: claims.threadId,
      withdrawnBy: claims.requestedBy,
    });
    return {
      request: agentRequest(withdrawn.request, "full", callerLineage(caller)?.grant),
      replayed: withdrawn.replayed,
      next: withdrawn.replayed ? "Already withdrawn." : "Request withdrawn.",
    };
  }

  /**
   * Resolves a caller-named `computerId` to its self Runner's execution environment and admits
   * this caller's lineage there. Unknown, removed, non-task, switched-off and unheld computers
   * all answer identically (rule 5).
   */
  async #resolveTargetComputer(caller: AgentCaller, computerId: DeviceId): Promise<EnvironmentId> {
    const runnerId = await this.#store.getDeviceSelfRunnerId(computerId);
    if (!runnerId) throw computerUnavailable();
    const environments = await this.#store.listEnvironmentsForUser(caller.userId);
    const environment = environments.find((candidate) => candidate.runnerId === runnerId);
    if (!environment) throw computerUnavailable();
    await this.#admitComputer(caller, environment.id);
    if (
      !environment.agentsOn ||
      (environment.temporary && !this.#isEnvironmentConnected(environment.id))
    )
      throw computerUnavailable();
    return environment.id;
  }

  /**
   * May this caller's lineage start or send work on this environment's computer now
   * (`admitExecutionComputer`)? Asked as soon as the environment is resolved, before anything
   * about that computer, its accounts or its tasks is read, so a computer the lineage does not
   * hold (or no longer holds, its own task's included) reads exactly like one that does not exist.
   * A chat paused meanwhile is neither: its standing read says it waits, so its message is given
   * back and decided when the chat is back (`chatWaitingError`), as the task tools' own read says.
   */
  async #admitComputer(caller: AgentCaller, environmentId: EnvironmentId): Promise<void> {
    const execution = await admitExecution(this.#store.database, {
      ownerUserId: caller.userId,
      subject: commandSubject(caller.key),
      allowWhileHomeHeld: true,
    }).catch((error: unknown) => {
      if (caller.kind === "connection" && caller.chat && connectionIsWaiting(error))
        throw chatWaitingError();
      throw error;
    });
    const admitted = await admitExecutionComputer(this.#store.database, execution, environmentId);
    if (!admitted) throw computerUnavailable();
  }

  async prepareDelegation({ caller, input }: DelegationCall) {
    const currentThread = callerThread(caller);
    const claims = callerContext(caller);
    const existingThread = input.taskId
      ? await this.#store.readTask(input.taskId, claims.requestedBy)
      : null;
    if (input.taskId && !existingThread) throw hiddenTarget("Target task is unavailable");
    if (existingThread) {
      assertMutableTarget(caller, existingThread);
      if (existingThread.purpose !== "task" || existingThread.id === currentThread.id) {
        throw badRequest("Choose another task for this delegation");
      }
      if (input.computerId) {
        throw badRequest("An existing task keeps its execution selection");
      }
    }
    // Only the personal owner's work delegates: the Home's owner check (its environment is not
    // where this work goes).
    await this.#execution.homeEnvironmentFor(claims.requestedBy);
    // A task stays on its own computer: work sent to an existing task runs where that task runs;
    // a new task runs on `computerId` when named, otherwise where this task runs.
    const environmentId = existingThread
      ? existingThread.environmentId
      : input.computerId
        ? await this.#resolveTargetComputer(caller, input.computerId)
        : currentThread.environmentId;
    if (!input.computerId) await this.#admitComputer(caller, environmentId);
    const environment = await this.#store.getEnvironment(environmentId);
    if (!environment) throw badRequest(unknownEnvironment, chooseExecutionNext);
    const placement = await delegationPlacement(this.#store, {
      environment,
      existingThread,
      harnessInstanceId: input.aiAccountId,
      model: input.model,
      parent: currentThread,
    });
    return { existingThread, environment, placement };
  }
  async authorizeDelegation(call: DelegationCall) {
    if (call.caller.kind !== "connection" && !call.input.create) await this.prepareDelegation(call);
    else if (!(await this.#priorStandaloneTask(call.caller, call.input, call.operationKey)))
      await (call.caller.kind === "connection"
        ? this.#prepareConnectionDelegation(call.caller, call.input)
        : this.prepareDelegation(call));
  }
  /**
   * The task an earlier call under this operationKey already created. Its
   * placement came from the person's defaults at that time, so a retry returns
   * it rather than resolving today's defaults; only what the caller itself
   * specified must still match.
   */
  async #priorStandaloneTask(
    caller: AgentCaller,
    input: DelegationCall["input"],
    operationKey: string,
  ): Promise<Command<"thread.start"> | null> {
    if (input.taskId) return null;
    const requestId = operationId(
      caller,
      operationKey,
      input.create ? "opensteer_task_create" : "opensteer_task_delegate",
    );
    const key = idempotencyKey(caller, requestId, "create");
    const prior = await this.#store.database
      .selectFrom("commands")
      .select(["type", "threadId", "payload"])
      .where("requestedBy", "=", caller.userId)
      .where("idempotencyKey", "=", key)
      .executeTakeFirst();
    if (!prior) return null;
    const start = AgentThreadStartSchema.safeParse({
      ...(typeof prior.payload === "object" ? prior.payload : {}),
      content: [{ type: "text", text: input.message }],
    });
    const requested: Record<string, unknown> = { ...start.data, ...start.data?.execution };
    const requestedEnvironmentId =
      input.computerId === undefined
        ? undefined
        : await this.#resolveTargetComputer(caller, input.computerId);
    const asked = {
      ...(requestedEnvironmentId === undefined ? {} : { environmentId: requestedEnvironmentId }),
      ...(input.aiAccountId === undefined ? {} : { harnessInstanceId: input.aiAccountId }),
      ...(input.model === undefined ? {} : { modelSelection: input.model }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.folder === undefined ? {} : { folder: input.folder }),
      ...(input.accessMode === undefined ? {} : { accessMode: input.accessMode }),
      ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
    };
    if (
      prior.type !== "thread.start" ||
      !start.success ||
      !prior.threadId ||
      Object.entries(asked).some(([field, value]) => !isDeepStrictEqual(requested[field], value))
    )
      throw new OpensteerError({
        code: "conflict",
        message: "The idempotency key was already used for a different command",
        next: "Use a new operationKey only for a distinct creation.",
      });
    await this.#threads.assertTarget(caller, prior.threadId);
    return start.data;
  }
  async #continueStandaloneTask(
    caller: Extract<AgentCaller, { kind: "connection" }>,
    input: DelegationCall["input"],
    requestId: string,
    observeCommandEffect?: ObserveCommandEffect,
  ) {
    const { existing: thread } = await this.#prepareConnectionDelegation(caller, input);
    if (!thread) throw hiddenTarget("Task is unavailable");
    const send: Command<"thread.sendMessage"> = {
      type: "thread.sendMessage",
      delivery: "queue",
      threadId: thread.id,
      content: [{ type: "text", text: input.message }],
      idempotencyKey: idempotencyKey(caller, requestId, "message"),
    };
    const result = await this.#through(
      caller,
      send,
      (door) =>
        this.#threads.sendInput(
          caller,
          {
            threadId: thread.id,
            requestedBy: caller.userId,
            content: send.content,
            policy: "queue",
            requireUnassigned: true,
            source: messageSource(caller, requestId),
            idempotencyKey: send.idempotencyKey,
          },
          undefined,
          door,
        ),
      observeCommandEffect,
    );
    return { ...result, thread };
  }
  async #startStandaloneTask(call: DelegationCall, requestId: string) {
    const { caller, input, observeCommandEffect } = call;
    const prior = await this.#priorStandaloneTask(caller, input, call.operationKey);
    if (prior)
      return this.#through(
        caller,
        prior,
        (door) => this.#threads.start(caller, prior, undefined, door),
        observeCommandEffect,
      );
    const placement =
      caller.kind === "connection"
        ? await this.#prepareConnectionDelegation(caller, input)
        : await this.prepareDelegation(call).then(({ environment, placement }) => ({
            ...placement,
            environmentId: environment.id,
          }));
    const { environmentId, harnessInstanceId, modelSelection } = placement;
    const accessMode = delegatedAccessMode(caller, input.accessMode);
    // Use the same field order as a replay parsed from the saved receipt. Input fingerprints include it.
    const start = AgentThreadStartSchema.parse({
      type: "thread.start",
      content: [{ type: "text", text: input.message }],
      environmentId,
      execution: { harnessInstanceId, modelSelection, accessMode },
      ...(input.folder ? { folder: input.folder } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.title ? { title: input.title } : {}),
      idempotencyKey: idempotencyKey(caller, requestId, "create"),
    });
    const revision = "harnessRevision" in placement ? placement.harnessRevision : undefined;
    return this.#through(
      caller,
      start,
      (door) =>
        this.#threads.start(caller, start, undefined, door, undefined, {
          ...(caller.kind !== "connection" ? { carried: true } : {}),
          ...(revision !== undefined ? { expectedHarnessRevision: revision } : {}),
        }),
      observeCommandEffect,
    );
  }
  async opensteer_task_delegate(call: DelegationCall) {
    const task = await this.#delegate(call);
    if (call.input.mode !== "wait" || ("disposition" in task && task.disposition === "cancelled"))
      return task;
    try {
      const wait = await this.opensteer_task_wait({
        ...call,
        input: {
          ...(task.assignmentId ? { delegationId: task.assignmentId } : { taskId: task.threadId }),
          timeoutMs: call.input.timeoutMs,
        },
      });
      return { ...task, ...wait.task, wait };
    } catch (error) {
      if (!canReportPartial(error)) throw unknownAfterEffect(error);
      return {
        ...task,
        next: "The task was accepted, but the wait failed. Check its status with opensteer_task_read and taskId.",
      };
    }
  }
  async #delegate(call: DelegationCall) {
    const { caller, operationKey } = call;
    let { input } = call;
    // A connection's task always stands alone; a Run or program asks for one.
    if (caller.kind === "connection" || input.create) {
      const requestId = operationId(
        caller,
        operationKey,
        input.create ? "opensteer_task_create" : "opensteer_task_delegate",
      );
      const delivered =
        caller.kind === "connection" && input.taskId
          ? await this.#continueStandaloneTask(caller, input, requestId, call.observeCommandEffect)
          : await this.#startStandaloneTask(call, requestId);
      const created = delivered.thread;
      const connectionAuthority = connectionAuthorityForLineage(caller);
      const thread = await this.#store
        .readTask(
          created.id,
          caller.userId,
          connectionAuthority ? { connectionAuthority } : undefined,
        )
        .catch((error: unknown) => {
          // A personal creation receipt remains usable if a subsequent refresh fails.
          // Never substitute an unscoped pending count under a connection's grant.
          if (connectionAuthority || !canReportPartial(error)) throw unknownAfterEffect(error);
          return created;
        });
      if (!thread) throw unknownAfterEffect();
      return {
        ...(input.mode !== "wait" &&
        !delivered.wasDuplicate &&
        delivered.input.state !== "cancelled"
          ? await this.#queuedReply(caller, thread.environmentId)
          : {}),
        initialMessageId: delivered.message.id,
        disposition:
          delivered.input.state === "cancelled"
            ? ("cancelled" as const)
            : delivered.run?.status === "queued"
              ? ("run-queued" as const)
              : ("pending" as const),
        assignmentId: null,
        link: formatReferenceLink(thread.id, thread.title),
        threadId: thread.id,
        runId: delivered.run?.id ?? null,
        runStatus: delivered.run?.status ?? null,
        status: "open" as const,
        title: thread.title,
        objective: null,
        result: null,
        pendingRequests: thread.pendingRequests,
        parentThreadId: null,
        environmentId: thread.environmentId,
        createdAt: thread.createdAt,
        finishedAt: null,
      };
    }
    const currentThread = callerThread(caller);
    const claims = callerContext(caller);
    const requestId = operationId(
      caller,
      operationKey,
      input.create ? "opensteer_task_create" : "opensteer_task_delegate",
    );

    if (caller.kind !== "run" && input.places?.length)
      throw badRequest("Program delegation cannot forward place references");

    return this.#commands.withInputAdmission(
      claims.requestedBy,
      idempotencyKey(caller, requestId, "delegate"),
      async () => {
        const { existingThread, environment, placement } = await this.prepareDelegation({
          caller,
          input,
          operationKey,
        });
        const normalizedFolder = input.folder !== undefined ? newThreadFolder(input.folder) : null;
        if (input.folder !== undefined && !normalizedFolder) {
          throw badRequest("Folder must be a valid relative subfolder or absolute path");
        }
        assertTaskFolderAccess(caller, normalizedFolder ?? undefined);
        if (
          normalizedFolder &&
          !existingThread &&
          !isAbsoluteThreadFolder(normalizedFolder) &&
          environment.kind !== "main"
        ) {
          throw badRequest("A folder given by a relative path works only on the main computer");
        }
        const delegateInput = {
          ...(placement.harnessRevision === undefined
            ? {}
            : { expectedHarnessRevision: placement.harnessRevision }),
          callerIntent: {
            requestId: requestId,
            requestFingerprint: fingerprint(input),
          },
          accessMode: existingThread?.accessMode ?? delegatedAccessMode(caller, input.accessMode),
          ...(existingThread ? { threadId: existingThread.id } : {}),
          createdBy: claims.requestedBy,
          environmentId: environment.id,
          ...(normalizedFolder && !existingThread ? { folder: normalizedFolder } : {}),
          harnessInstanceId: placement.harnessInstanceId,
          idempotencyKey: idempotencyKey(caller, requestId, "delegate"),
          modelSelection: placement.modelSelection,
          origin: delegationOrigin(caller, requestId),
          task: [{ text: input.message, type: "text" }, ...(input.places ?? [])],
          title: input.title ?? provisionalThreadTitle(input.message),
          titleSource: input.title === undefined ? "provisional" : "chosen",
          ...(input.topLevel ? { topLevel: true } : {}),
        } as const;
        const delegatedType = existingThread ? "thread.sendMessage" : "thread.start";
        const replayed = await this.#store.findDelegatedThreadByIdempotency(delegateInput);
        if (replayed) {
          call.observeCommandEffect?.(delegatedType, () => "done");
          return this.#taskAfterEffect(caller, replayed.assignment);
        }
        if (input.places?.length) {
          if (!this.#placeContext) throw conflict("Place forwarding is unavailable on this Host");
          await this.#placeContext.assertDelegated({
            ownerId: claims.requestedBy,
            parent: currentThread,
            parts: input.places,
            ...(existingThread ? { targetThread: existingThread } : {}),
          });
        }
        // `prepareDelegation` admitted the computer before reading anything about it.
        if (!this.#takesWork(environment.id)) {
          const notice = await this.#threads.returning(claims.requestedBy, environment.id);
          if (notice) {
            throw conflict(
              `${returnHint(notice)} Wait until the computer reconnects before trying again.`,
              true,
            );
          }
          throw conflict("Selected computer is not connected", true);
        }
        const harness = await this.#store.getHarnessInstance(delegateInput.harnessInstanceId);
        if (!harness?.enabled)
          throw badRequest("Selected AI account is disabled or unavailable", chooseExecutionNext);
        if (!this.#canRunHarness(environment.id, harness.driverKind))
          throw badRequest(`Selected computer cannot run ${harness.driverKind} AI accounts`);
        // A mode the delegator chose is a promise the task's own engine has to keep.
        if (input.accessMode)
          this.#assertAccessMode(environment.id, harness.driverKind, delegateInput.accessMode);
        const delegated = await delegationEffect(call.observeCommandEffect, delegatedType, () =>
          this.#commands.delegateAdmittedThread({
            admission: mutationAdmission(
              caller,
              "opensteer_task_delegate",
              input,
              requestId,
              existingThread ? [existingThread.id] : [],
            ),
            input: delegateInput,
          }),
        );
        if (delegated.browserUsage) this.#onBrowserUsage?.(delegated.browserUsage);
        return this.#taskAfterEffect(caller, delegated.assignment);
      },
    );
  }

  async card_request({ caller, input, operationKey }: ToolCall<"card_request">) {
    const claims = requireRun(caller).claims;
    const result = await this.#savedLogins.useCard({
      deploymentId: this.#deploymentId,
      callId: operationId(caller, operationKey, "card_request"),
      ownerId: claims.requestedBy,
      reason: input.reason,
      runId: claims.runId,
      tabId: input.tabId,
      site: input.site,
      threadId: claims.threadId,
    });
    const request =
      "requestId" in result && result.requestId
        ? await this.#store.requests.get(result.requestId)
        : await this.#store.requests.findByCallIdentity({
            callId: operationId(caller, operationKey, "card_request"),
            originatingRunId: claims.runId,
          });
    return cardAgentResult(result, request);
  }

  async saved_login_request({ caller, input, operationKey }: ToolCall<"saved_login_request">) {
    const claims = requireRun(caller).claims;
    const result = await this.#savedLogins.useSavedLogin({
      deploymentId: this.#deploymentId,
      loginFill: this.#supportsLoginFill(claims),
      callId: operationId(caller, operationKey, "saved_login_request"),
      ownerId: claims.requestedBy,
      reason: input.reason,
      runId: claims.runId,
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
      site: input.site,
      threadId: claims.threadId,
    });
    const request =
      "requestId" in result && result.requestId
        ? await this.#store.requests.get(result.requestId)
        : await this.#store.requests.findByCallIdentity({
            callId: operationId(caller, operationKey, "saved_login_request"),
            originatingRunId: claims.runId,
          });
    return savedLoginAgentResult(result, request);
  }

  async chrome_cookies_request({
    caller,
    input,
    operationKey,
  }: ToolCall<"chrome_cookies_request">) {
    const claims = requireRun(caller).claims;
    const result = await this.#browserSources.agentCopyChromeCookies({
      deploymentId: this.#deploymentId,
      callId: operationId(caller, operationKey, "chrome_cookies_request"),
      ownerId: claims.requestedBy,
      reason: input.reason,
      runId: claims.runId,
      tabId: input.tabId,
      site: input.site,
      threadId: claims.threadId,
    });
    const request =
      "requestId" in result && result.requestId
        ? await this.#store.requests.get(result.requestId)
        : await this.#store.requests.findByCallIdentity({
            callId: operationId(caller, operationKey, "chrome_cookies_request"),
            originatingRunId: claims.runId,
          });
    return chromeCookiesAgentResult(result, request);
  }

  /** Full Disk Access on a Mac this task works on: its own computer, or one it reaches over SSH. */
  async requestFullDiskAccess(call: ToolCall<"access_request">, computerId: DeviceId) {
    const caller = call.caller.kind === "connection" ? requireRun(call.caller) : call.caller;
    const callId = operationId(caller, call.operationKey, "access_request");
    const runnerId =
      caller.kind === "run"
        ? caller.claims.runnerId
        : caller.program.kind === "trigger"
          ? caller.program.runnerId
          : (await this.#store.getEnvironment(caller.anchor.environmentId))?.runnerId;
    if (!runnerId) throw conflict("Selected computer is not available.");
    const own = await this.#store.getRunnerHomeDeviceId(runnerId);
    const grant = callerLineage(caller)?.grant ?? null;
    const reached = (await this.#store.listReachableMachines(caller.userId, runnerId)).filter(
      ({ deviceId }) => reachesAccessTarget(grant, { kind: "files", deviceId }, []),
    );
    const ownDevice =
      own && reachesAccessTarget(grant, { kind: "files", deviceId: own }, []) ? own : undefined;
    const deviceId =
      computerId === own || computerId === String(runnerId)
        ? ownDevice
        : reached.find(
            (machine) => String(machine.runnerId) === computerId || machine.deviceId === computerId,
          )?.deviceId;
    if (!deviceId) throw accessUnavailable({ kind: "files", deviceId: computerId });
    const needs = await this.#needAsk.permission(deviceId, "full-disk-access");
    if (!needs)
      throw badRequest("Full Disk Access is already on there, or that computer is not a Mac.");
    const { request, replayed } = await this.#needAsk.open(caller, needs, {
      id: callId,
      reason: call.input.reason,
    });
    return {
      kind: "person.question" as const,
      replayed,
      requestId: request.id,
      status: request.status,
      link: formatReferenceLink(request.id, "Full Disk Access"),
      next:
        request.status === "pending"
          ? requestPendingGuidance
          : request.status === "fulfilled"
            ? "macOS Full Disk Access is on. What agents may use of its files in Opensteer is separate."
            : "The request is closed. Continue without this access.",
    };
  }

  /** A browser profile, asked through `access_request`. */
  async requestBrowserProfile(
    { caller, input, operationKey }: ToolCall<"access_request">,
    ask: AccessAskOf<"browser-profile">,
  ) {
    const activeCaller = caller.kind === "connection" ? requireRun(caller) : caller;
    const requestId = operationId(activeCaller, operationKey, "access_request");

    const result = await this.#browser.requestAccess({
      grant: callerLineage(caller)?.grant,
      callId: requestId,
      ownerId: activeCaller.userId,
      reason: input.reason,
      ...(activeCaller.kind === "run"
        ? { runId: activeCaller.claims.runId }
        : activeCaller.program.kind === "trigger"
          ? { originatingOccurrenceId: activeCaller.program.occurrenceId }
          : { originatingWatchActivationId: activeCaller.program.activationId }),
      suggestion: ask.profileId
        ? { kind: "existing", profileId: ask.profileId }
        : ask.name
          ? { kind: "new", suggestedName: ask.name }
          : { kind: "user_choice" },
      threadId: callerThread(activeCaller).id,
    });
    return {
      ...result,
      link: result.requestId ? formatReferenceLink(result.requestId, "Browser profile") : undefined,
      next:
        result.status === "pending"
          ? requestPendingGuidance
          : result.status === "fulfilled"
            ? result.profile
              ? `The person chose browser profile ${result.profile.id}. Use tab_open with that profileId.`
              : "Profile access was approved. Check available profiles with browser_profile_list."
            : "The request is closed. Continue without this profile.",
    };
  }

  async opensteer_task_send({
    caller,
    input,
    operationKey,
    observeCommandEffect,
  }: ToolCall<"opensteer_task_send">) {
    const anchor = caller.kind === "connection" ? null : callerThread(caller);
    const requestId = operationId(caller, operationKey, "opensteer_task_send");
    const destination = ThreadIdSchema.parse(input.taskId);
    if (destination === anchor?.id && caller.kind === "run")
      throw badRequest("An agent cannot message its own active task");
    const thread = await this.#store.readTask(destination, caller.userId);
    if (!thread) throw hiddenTarget("task is unavailable to this user");
    if (caller.kind !== "connection" || input.delivery !== "queue")
      assertMutableTarget(caller, thread);
    const sendKey = idempotencyKey(caller, requestId, "message");
    const delivered = await this.#through(
      caller,
      {
        type: "thread.sendMessage",
        threadId: thread.id,
        content: [{ type: "text", text: input.message }],
        // A report is a quieter queue: the same widening, the same command.
        delivery: input.delivery === "steer" ? "steer" : "queue",
        ...(input.freshContext !== undefined ? { freshContext: input.freshContext } : {}),
        idempotencyKey: sendKey,
      },
      (door) =>
        this.#threads.sendInput(
          caller,
          {
            content: [{ type: "text", text: input.message }],
            idempotencyKey: sendKey,
            policy: input.delivery,
            ...(input.freshContext !== undefined ? { freshContext: input.freshContext } : {}),
            requestedBy: caller.userId,
            source: messageSource(caller, requestId),
            threadId: thread.id,
          },
          caller.kind === "connection"
            ? undefined
            : mutationAdmission(caller, "opensteer_task_send", input, requestId, [thread.id]),
          door,
        ),
      observeCommandEffect,
    );
    return {
      ...(delivered.disposition === "pending" || delivered.disposition === "run-queued"
        ? await this.#queuedReply(caller, thread.environmentId)
        : {}),
      ...(delivered.disposition === "pending"
        ? { paused: delivered.inputQueuePaused ?? thread.inputQueuePaused }
        : {}),
      assignmentId: delivered.input.assignmentId,
      link: formatReferenceLink(delivered.message.id, `Message · ${thread.title}`),
      disposition: delivered.disposition,
      messageId: delivered.message.id,
      runId: delivered.run?.id ?? null,
    };
  }
  async #prepareConnectionDelegation(
    caller: Extract<AgentCaller, { kind: "connection" }>,
    input: DelegationCall["input"],
  ) {
    if (input.places?.length) throw badRequest("Connected agents cannot forward place references");
    const existing = input.taskId ? await this.#threads.assertTarget(caller, input.taskId) : null;
    if (existing && existing.purpose !== "task") throw badRequest("Choose a work task");
    if (existing && input.computerId)
      throw badRequest("An existing task keeps its execution selection");
    // A connection has no task of its own: its new task runs on `computerId` when named,
    // otherwise on the Home's computer.
    const environmentId = existing
      ? existing.environmentId
      : input.computerId
        ? await this.#resolveTargetComputer(caller, input.computerId)
        : await this.#execution.homeEnvironmentFor(caller.userId);
    if (!input.computerId) await this.#admitComputer(caller, environmentId);
    if (existing) {
      const assignment = await this.#store.database
        .selectFrom("delegations")
        .select("id")
        .where("childThreadId", "=", existing.id)
        .where("status", "=", "open")
        .executeTakeFirst();
      if (assignment) throw conflict("task already has an open delegation");
    }
    const named = existing?.harnessInstanceId ?? input.aiAccountId;
    const automatic = named
      ? null
      : await newTaskSelection(this.#store, caller.userId, environmentId);
    const harnessInstanceId = named ?? automatic?.harnessInstanceId;
    if (!harnessInstanceId)
      throw badRequest(
        "No default AI account is available for a new task. Ask the person to choose one.",
      );
    const modelSelection =
      existing?.modelSelection ??
      input.model ??
      automatic?.modelSelection ??
      chosenOn(
        (await this.#store.getExecutionPreferences(caller.userId)).history,
        environmentId,
      ).find((choice) => choice.harnessInstanceId === harnessInstanceId)?.modelSelection ??
      catalogDefaultModelSelection(
        await this.#store.getHarnessCatalog(environmentId, harnessInstanceId),
      );
    if (!modelSelection)
      throw badRequest(
        "No default model is available for a new task. Ask the person to choose one.",
      );
    return {
      existing,
      environmentId,
      harnessInstanceId,
      modelSelection,
    };
  }
  async opensteer_task_configure({
    caller,
    input,
    operationKey,
    observeCommandEffect,
  }: ToolCall<"opensteer_task_configure">) {
    const target = await this.#reachableThread(caller, input.taskId);
    const configure = {
      type: "thread.execution.update" as const,
      threadId: target.id,
      harnessInstanceId: input.aiAccountId ?? target.harnessInstanceId,
      modelSelection: input.modelSelection ?? target.modelSelection,
      idempotencyKey: idempotencyKey(
        caller,
        operationId(caller, operationKey, "opensteer_task_configure"),
        "configure",
      ),
    };
    const thread =
      input.aiAccountId || input.modelSelection
        ? (
            await this.#through(
              caller,
              configure,
              (door) => this.#threads.configure(caller, configure, door),
              observeCommandEffect,
            )
          ).thread
        : target;
    return {
      next: "Saved for the next turn. The current turn keeps its model.",
      providerSessionId: thread.providerSessionId,
      link: formatReferenceLink(thread.id, thread.title),
      threadId: thread.id,
      environmentId: thread.environmentId,
      harnessInstanceId: thread.harnessInstanceId,
      modelSelection: thread.modelSelection,
    };
  }
  async opensteer_task_queue({
    caller,
    input,
    operationKey,
    observeCommandEffect,
  }: Omit<ToolCall<"opensteer_task_queue">, "input"> & {
    input: Omit<ToolCall<"opensteer_task_queue">["input"], "action"> & {
      action: "list" | "cancel" | "move" | "steer" | "resume";
    };
  }) {
    const target = await this.#reachableThread(caller, input.taskId);
    if (input.action === "list")
      return { action: input.action, ...(await this.#queue(caller, target)) };
    await this.#threads.assertTarget(caller, target.id);
    const command = {
      threadId: target.id,
      idempotencyKey: idempotencyKey(
        caller,
        operationId(caller, operationKey, "opensteer_task_queue"),
        "queue",
      ),
    };
    switch (input.action) {
      case "cancel": {
        const cancel = {
          ...command,
          type: "thread.input.cancel" as const,
          messageId: input.messageId!,
        };
        await this.#through(
          caller,
          cancel,
          (door) => this.#threads.cancel(caller, cancel, undefined, door),
          observeCommandEffect,
        );
        break;
      }
      case "move": {
        const move = {
          ...command,
          type: "thread.input.move" as const,
          messageId: input.messageId!,
          beforeMessageId: input.beforeMessageId!,
        };
        await this.#through(
          caller,
          move,
          (door) => this.#threads.move(caller, move, undefined, door),
          observeCommandEffect,
        );
        break;
      }
      case "steer": {
        const steer = {
          ...command,
          type: "thread.input.steer" as const,
          messageId: input.messageId!,
          expectedRunId: input.expectedRunId!,
        };
        await this.#through(
          caller,
          steer,
          (door) => this.#threads.steer(caller, steer, undefined, door),
          observeCommandEffect,
        );
        break;
      }
      case "resume": {
        const resume = { ...command, type: "thread.inputQueue.resume" as const };
        await this.#through(
          caller,
          resume,
          (door) => this.#threads.resume(caller, resume, door),
          observeCommandEffect,
        );
        break;
      }
    }
    return {
      action: input.action,
      ...(input.messageId ? { affectedMessageId: input.messageId } : {}),
      ...(input.action === "resume"
        ? {
            wasPaused: target.inputQueuePaused,
            next: target.inputQueuePaused
              ? "The hold was released. A new turn has not been confirmed."
              : "The queue was already unpaused.",
          }
        : {}),
      ...(await this.#queue(caller, target).catch((error: unknown) => {
        throw unknownAfterEffect(error);
      })),
    };
  }
  async #queue(caller: AgentCaller, thread: Thread) {
    const queue = await this.#store.getThreadInputQueue({
      threadId: thread.id,
      requestedBy: caller.userId,
      authority: threadCallerAuthority(caller),
    });
    return {
      link: formatReferenceLink(thread.id, thread.title),
      paused: queue.paused,
      items: queue.items.map(({ message, canCancel, canMove, canSteer }) => {
        const plain = stripRefs(message.preview);
        const preview = utf8Prefix(plain, 500);
        return {
          messageId: message.id,
          revision: message.revision,
          link: formatReferenceLink(message.id, `Message · ${thread.title}`),
          author: message.author,
          preview,
          truncated: message.truncated || preview !== plain,
          canCancel,
          canMove,
          canSteer,
        };
      }),
    };
  }
  async opensteer_task_wait(
    call: Omit<ToolCall<"opensteer_task_wait">, "input"> & {
      input: {
        taskId?: ThreadId | undefined;
        delegationId?: import("@opensteer/core").AssignmentId | undefined;
        afterMessageId?: import("@opensteer/core").MessageId | undefined;
        timeoutMs: number;
      };
    },
  ) {
    const { caller, input } = call;
    const lastSaid =
      caller.kind === "run"
        ? () =>
            lastPersonMessageInRun(this.#store.database, {
              threadId: caller.thread.id,
              runId: caller.claims.runId,
            })
        : undefined;
    // Before every other read: a message that arrives during those ends the wait as well.
    const heard = await lastSaid?.();
    // A caller waiting on the conversation of a task it assigned is waiting on that task: the
    // result it is handed must not also return to it by itself.
    const own = input.taskId ? await this.#assignedTask(caller, input.taskId) : undefined;
    const authority = caller.kind === "connection" ? threadCallerAuthority(caller) : undefined;
    const connectionAuthority = connectionAuthorityForLineage(caller);
    const assignmentId = input.delegationId ?? (input.afterMessageId ? undefined : own);
    const assignment = assignmentId ? await this.#visibleAssignment(caller, assignmentId) : null;
    if (assignmentId && !assignment) throw hiddenTarget("delegation is unavailable");
    const threadId = assignment?.workerThreadId ?? input.taskId!;
    const waitingForMessage = !assignment && input.afterMessageId !== undefined;
    await this.#assertWaitTarget(caller, threadId, waitingForMessage);
    // Watching its own task's messages holds that task's return too: it reads the result at the end.
    const held = assignment?.id ?? own;
    const waitId = held
      ? await beginAssignmentResultWait(this.#store.database, {
          assignmentId: held,
          authority: threadCallerAuthority(caller),
          timeoutMs: input.timeoutMs,
          ...(call.signal ? { signal: call.signal } : {}),
        })
      : null;
    try {
      let runId: import("@opensteer/core").RunId | undefined;
      let afterSequence: import("@opensteer/core").Sequence | undefined;
      const anchorId = caller.kind === "connection" ? undefined : callerThread(caller).id;
      const rights = caller.kind === "run" ? [runAuthorityScope(caller.claims.runId)] : [];
      // What was read last, if it told nothing; and whether anything but the watched task has
      // changed since: the caller's own task (its Run's end, the person's word), its access.
      let quiet:
        { readonly environmentId: EnvironmentId; readonly read: ThreadWaitSnapshot } | undefined;
      let more = true;
      const wait = new ThreadWaitService({
        subscribe: (wake) => {
          const unobserve = this.#realtime.observeScopes(
            [`thread:${threadId}`, ...(anchorId ? [`thread:${anchorId}`] : []), ...rights],
            (scopes) => {
              if (
                scopes.has("deployment") ||
                rights.some((scope) => scopes.has(scope)) ||
                !anchorId ||
                scopes.has(`thread:${anchorId}`)
              )
                more = true;
              wake();
            },
          );
          const unobserveNotices = this.#realtime.observe((change) => {
            if (caller.kind !== "program" || change.type !== "host.triggers-changed") return;
            more = true;
            wake();
          });
          return () => {
            unobserve();
            unobserveNotices();
          };
        },
        read: ({ signal, expiresAt }) =>
          withDatabaseOperationSignal(signal, expiresAt, async () => {
            if (
              quiet?.read.run &&
              !more &&
              (await threadWaitStillQuiet(this.#store.database, {
                threadId,
                run: quiet.read.run,
                until: assignment
                  ? { assignmentId: assignment.id }
                  : input.afterMessageId
                    ? { afterMessageId: input.afterMessageId }
                    : { afterSequence: afterSequence ?? zeroSequence },
              }))
            )
              return { ...quiet.read, connected: this.#takesWork(quiet.environmentId) };
            // Before the reads: what changes during them is read again.
            more = false;
            quiet = undefined;
            await call.checkLive?.();
            const thread = await this.#store.readTask(threadId, caller.userId);
            if (!thread) throw hiddenTarget("task is unavailable");

            await this.#assertWaitTarget(caller, threadId, waitingForMessage);
            await withDatabaseTransaction(this.#store.database, (tx) =>
              assertThreadCaller(tx, threadCallerAuthority(caller)),
            );
            const snapshot = await readThreadWaitSnapshot(this.#store.database, {
              threadId: thread.id,
              userId: caller.userId,
              ...(!assignment && runId ? { runId } : {}),
              ...(assignment ? { assignmentId: assignment.id } : {}),
              ...(connectionAuthority ? { connection: connectionAuthority } : {}),
              ...(input.afterMessageId ? { afterMessageId: input.afterMessageId } : {}),
              ...(!assignment && afterSequence ? { afterSequence } : {}),
            });
            runId ??= snapshot.run?.id;
            afterSequence ??= snapshot.lastSequence ?? zeroSequence;
            const task = assignment
              ? await this.#store.getAssignmentForOwner({
                  assignmentId: assignment.id,
                  ownerId: caller.userId,
                })
              : null;
            if (assignment && !task) throw hiddenTarget("delegation is unavailable");
            const connection =
              caller.kind === "connection"
                ? await this.#store.database
                    .selectFrom("agentConnections")
                    .select("expiresAt")
                    .where("id", "=", caller.connectionId)
                    // A bridge has no expiry to report.
                    .where("bridgeAccountId", "is", null)
                    .executeTakeFirst()
                : undefined;
            const said = await lastSaid?.();
            await call.checkLive?.();
            const read = {
              ...snapshot,
              personSpoke: said !== heard,
              ...(task ? { settled: task.status !== "open", messages: [] } : {}),
              ...(connection ? { authorityExpiresAt: connection.expiresAt.getTime() } : {}),
              connected: this.#takesWork(thread.environmentId),
              messages: assignment ? [] : await this.#readableMessages(caller, snapshot.messages),
            };
            // Work for a connected agent is read in full, so that a narrowed grant ends its wait at
            // once; so is a delegation between two Runs, which the next one is to be read for.
            if (
              anchorId &&
              !connectionAuthority &&
              snapshot.runHoldsCompletion &&
              threadWaitEnding(read) === null
            )
              quiet = { environmentId: thread.environmentId, read };
            return read;
          }),
      });
      const finishWait =
        caller.kind === "run" ? this.#questionNotices?.wait(caller.thread.id, threadId) : undefined;
      const result = await whileWaiting(
        call.waiting,
        wait.wait({
          timeoutMs: input.timeoutMs,
          ...(call.signal ? { signal: call.signal } : {}),
        }),
      ).then(
        (result) => {
          finishWait?.(result.pendingRequest?.id);
          return result;
        },
        (error: unknown) => {
          finishWait?.();
          throw error;
        },
      );
      await call.checkLive?.();
      const target = await this.#store.readTask(threadId, caller.userId);
      if (!target) throw hiddenTarget("task is unavailable");

      await withDatabaseTransaction(this.#store.database, (tx) =>
        assertThreadCaller(tx, threadCallerAuthority(caller), { threadId, readOnly: true }),
      );
      // Watching its own task's messages hands the caller the final reply too, once it has settled.
      const settled = assignment?.id ?? (result.status === "settled" ? own : undefined);
      const connectedTask =
        authority?.kind === "connection" && !assignment
          ? await readConnectionChildResult(this.#store.database, {
              authority,
              childThreadId: threadId,
            })
          : undefined;
      const task =
        settled && result.status === "settled"
          ? await readAssignmentResult(this.#store.database, {
              assignmentId: settled,
              authority: threadCallerAuthority(caller),
              ...(connectionAuthority ? { connectionAuthority } : {}),
              ...(call.signal ? { signal: call.signal } : {}),
            })
          : connectedTask;
      const work = await this.#readTaskWork(caller, [threadId]);
      const workspaceReturn =
        result.status === "offline" || result.status === "timed_out"
          ? await this.#returning(caller, target.environmentId)
          : undefined;
      const keepWaiting = `To keep waiting, call ${input.delegationId ? "opensteer_delegation_wait" : "opensteer_task_wait"}.`;
      // Oldest first, so the last item is where the next wait resumes.
      const items = boundedThreadItems(
        result.messages.map((message) => messageItem(message, 20_000)),
      );
      return {
        status: result.status,
        ...(workspaceReturn ? { workspaceReturn } : {}),
        work: work.get(threadId) ?? idleTaskWork,
        ...(task ? { task: taskItem(task.assignment, task.result) } : {}),
        ...(result.run
          ? {
              run: {
                ...result.run,
                link: formatReferenceLink(result.run.id, `Run · ${target.title}`),
              },
            }
          : {}),
        ...(result.pendingRequest
          ? {
              pendingRequest: {
                ...result.pendingRequest,
                link: formatReferenceLink(
                  RequestIdSchema.parse(result.pendingRequest.id),
                  "Request",
                ),
              },
            }
          : {}),
        items,
        ...(items.length ? { afterMessageId: items.at(-1)!.itemId } : {}),
        ...(result.pendingRequest
          ? {
              next: "A Request is pending in Opensteer. Read it with opensteer_request_read using pendingRequest.id.",
            }
          : result.personSpoke && result.status === "running"
            ? {
                next: "The person wrote to this task. You read it next. The work you waited for goes on, and its result reaches you by itself.",
              }
            : result.status === "timed_out"
              ? {
                  next: [
                    waitTimedOutText,
                    caller.kind === "run" &&
                    this.#questionNotices?.isWaitingFor(threadId, caller.thread.id)
                      ? "The other task is waiting for you too."
                      : undefined,
                    workspaceReturn
                      ? returnHint(workspaceReturn)
                      : this.#isEnvironmentConnected(target.environmentId)
                        ? await this.#taskStartHint(target, result.run?.status)
                        : "The computer was asleep. It was asked to wake and is not connected yet.",
                    ...(waitId && caller.kind === "run"
                      ? [
                          "With nothing else to do, end your reply: the result comes back to you by itself.",
                        ]
                      : []),
                    // By name: after a delegation that waited, "again" could start the work twice.
                    keepWaiting,
                  ]
                    .filter(Boolean)
                    .join(" "),
                }
              : workspaceReturn
                ? {
                    next: `${returnHint(workspaceReturn)} Wait for the computer to reconnect. ${keepWaiting}`,
                  }
                : assignment && task
                  ? { next: "The delegated reply, when collected here, is in task.result." }
                  : {}),
        hasMore: result.hasMore === true || items.length < result.messages.length,
      };
    } finally {
      if (held && waitId) {
        await withoutDatabaseOperationSignal(() =>
          endAssignmentResultWait(this.#store.database, { assignmentId: held, waitId }),
        );
      }
    }
  }
  // Being able to read a task need not mean holding the computer that runs it.
  async #returning(caller: AgentCaller, environmentId: EnvironmentId) {
    if (this.#isEnvironmentConnected(environmentId)) return;
    const notice = await this.#threads.returning(caller.userId, environmentId);
    if (!notice) return;
    const lineage = callerLineage(caller);
    if (!lineage) return notice;
    const grant = effectiveConnectionGrant(lineage.grant, caller.agentConnection?.bridgeSenders);
    if (grant.scope === "selected") {
      if (!grant.tasks) return;
      const held = await admittedExecutionComputers(this.#store.database, caller.userId, grant, [
        environmentId,
      ]);
      if (!held.has(environmentId)) return;
    }
    return notice;
  }

  async #queuedReply(caller: AgentCaller, environmentId: EnvironmentId) {
    // A failed status read after delivery must never obscure its receipt.
    const workspaceReturn = await this.#returning(caller, environmentId).catch(() => undefined);
    return workspaceReturn
      ? {
          workspaceReturn,
          next: `${returnHint(workspaceReturn)} Already queued. Use opensteer_task_wait to follow it.`,
        }
      : {};
  }

  /** The newest task on `threadId` that this very caller assigned, if it assigned one. */
  async #assignedTask(caller: AgentCaller, threadId: Thread["id"]) {
    if (caller.kind === "connection") return undefined;
    const authority = threadCallerAuthority(caller);
    if (authority.kind === "connection") return undefined;
    const row = await this.#store.database
      .selectFrom("delegations")
      .select("id")
      .where("childThreadId", "=", threadId)
      .where(
        authority.kind === "run"
          ? "parentRunId"
          : authority.kind === "trigger"
            ? "parentOccurrenceId"
            : "parentWatchActivationId",
        "=",
        authority.kind === "run"
          ? authority.scope.runId
          : authority.kind === "trigger"
            ? authority.scope.occurrenceId
            : authority.scope.activationId,
      )
      .orderBy("createdAt", "desc")
      .limit(1)
      .executeTakeFirst();
    return row?.id;
  }
  async #assertWaitTarget(caller: AgentCaller, threadId: Thread["id"], waitingForMessage: boolean) {
    if (caller.kind === "connection") return;
    let current: Thread["id"] | null = callerThread(caller).id;
    if (current === threadId) throw badRequest("Cannot wait on yourself");
    // A parent can publish a message while its helper is still working.
    if (waitingForMessage) return;
    const visited = new Set<string>();
    while (current && !visited.has(current)) {
      visited.add(current);
      const assigned = await this.#store.database
        .selectFrom("delegations")
        .select("parentThreadId")
        .where("childThreadId", "=", current)
        .where(runLiveAssignment())
        .executeTakeFirst();
      current = assigned?.parentThreadId ?? null;
      if (current === threadId)
        throw badRequest(
          "Cannot wait for a task you are working for to finish. Use afterMessageId for messages.",
        );
    }
  }
  async #reachableThread(caller: AgentCaller, threadId?: Thread["id"]) {
    const thread = await this.#store.readTask(taskTargetId(caller, threadId), caller.userId);
    if (!thread) throw hiddenTarget("task is unavailable");

    return thread;
  }
}
function forbidden(message: string, next?: string): OpensteerError {
  return refused("forbidden", message, next);
}

function badRequest(message: string, next?: string): OpensteerError {
  return refused("bad_request", message, next);
}

function conflict(message: string, retryable = false): OpensteerError {
  return new OpensteerError({ code: "conflict", message, retryable });
}

/** The connection whose lineage alone a selected grant may reach; undefined otherwise. */
function selectedLineageId(caller: AgentCaller): string | undefined {
  const lineage = callerLineage(caller);
  return lineage?.grant.scope === "selected" ? lineage.agentConnectionId : undefined;
}
function lineageOption(caller: AgentCaller): { readonly lineageConnectionId?: string } {
  const lineageConnectionId = selectedLineageId(caller);
  return lineageConnectionId === undefined ? {} : { lineageConnectionId };
}
/**
 * The store as agent tools hold it: without the person's own read of a task, so a tool reads a
 * task only as its caller.
 */
export type AgentToolStore = Omit<OpensteerStore, "getThreadForOwner">;
