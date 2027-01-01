import { createHash } from "node:crypto";
import type { WorkspaceFor } from "../identity/managed-workspace.js";
import { workspaceReturnLabel, type WorkspaceReturn } from "@opensteer/protocol";
import {
  sealRequestResponse,
  type RequestResponseVault,
} from "../identity/request-response-vault.js";
import { newTaskSelection } from "../agents/new-task-selection.js";
import type { AuthSessionId } from "@opensteer/core";
import {
  AgentConnectionIdSchema,
  notAllowedByCompany,
  threadAccessModeAtMost,
  enforceableAccessMode,
  notAllowedBy,
  createId,
  DEFAULT_THREAD_ACCESS_MODE,
  provisionalThreadTitle,
  isAbsoluteThreadFolder,
  isPlaceContentPart,
  OpensteerError,
  usable,
  type UserId,
  type EnvironmentId,
  type HarnessId,
  type ThreadAccessMode,
  type CompanyPolicy,
  type ModelAccess,
  type ModelSelection,
  type ThreadId,
  harnessDriverLabel,
} from "@opensteer/core";
import { isRetryableHarnessCatalogStatus } from "@opensteer/harness";
import type {
  OpensteerStore,
  EnqueueThreadInputRequest,
  ThreadMutationAdmission,
} from "@opensteer/database";
import {
  refreshAgentQueues,
  stopAgent,
  earlierBootProvenContained,
  requireAccountInPlace,
  type AccountInPlace,
} from "@opensteer/database";
import type { CommandService, RunnerRegistry } from "@opensteer/orchestration";
import type { BackgroundWorkOutput, HarnessInstanceCatalog } from "@opensteer/protocol";
import {
  matchModelSelection,
  modelOptionUnavailableMessage,
  storedModelSelection,
} from "../agents/model-selection.js";
import type { HostApiCommand } from "@opensteer/protocol";
import { callerLineage, type AgentCaller } from "../mcp/agent-caller.js";
import { threadCallerAuthority, messageSource } from "../mcp/operations.js";
import {
  approvedTaskCommand,
  isCommandAuthority,
  type CommandAuthority,
} from "../commands/dispatch.js";
import { write as assertThreadAccess } from "../mcp/tool-access.js";
import type { PlaceContextService } from "../computer-use/place-context-service.js";
import type { BrowserService } from "../browser/browser-service.js";
import type { FollowingWork } from "../main-computer/following-work.js";
type ThreadActor =
  | {
      readonly kind: "person";
      readonly agentStop?: { readonly connectionId: string; readonly stoppedAt: Date } | undefined;
      readonly userId: UserId;
    }
  | AgentCaller;
export function assertTaskFolderAccess(actor: ThreadActor, folder: string | undefined) {
  if (
    folder &&
    actor.kind !== "person" &&
    isAbsoluteThreadFolder(folder) &&
    actor.accessMode !== "full-access"
  )
    throw new OpensteerError({
      code: "forbidden",
      message: "Folders outside Agent home require full access",
    });
}

type Command<K extends HostApiCommand["type"]> = Extract<
  HostApiCommand,
  {
    readonly type: K;
  }
>;
/**
 * What a ThreadService reads of the store, and nothing more. A stand-in store implements these
 * (host.integration.test.ts checks its stand-in against this), so a method the service starts
 * using fails the typecheck there, not a test run.
 */
export type ThreadServiceStore = Pick<
  OpensteerStore,
  | "clearThreadStartHold"
  | "confirmThreadUnconfirmedStop"
  | "company"
  | "harnessCatalogView"
  | "getModelAccess"
  | "getEnvironment"
  | "findThreadCreationByIdempotency"
  | "getAgentHomeSettings"
  | "getExecutionPreferences"
  | "listHarnessInstances"
  | "listHarnessCatalogs"
  | "listEnvironments"
  | "getHarnessCatalog"
  | "getHarnessInstance"
  | "hasAcceptedThreadInput"
  | "readTask"
  | "readThreadUnconfirmedStop"
  | "stopBackgroundWork"
  | "activeAgentTasks"
> & {
  readonly requests?: Pick<
    OpensteerStore["requests"],
    "mayNeedHomeAuth" | "settleHomeAuthForHarness"
  >;
};
export class ThreadService {
  readonly options: {
    readonly store: ThreadServiceStore;
    readonly workspaceFor?: WorkspaceFor;
    readonly requestResponseVault?: RequestResponseVault;
    readonly commands: CommandService;
    readonly runners: Pick<
      RunnerRegistry,
      | "takesWork"
      | "canRunHarness"
      | "harnessAccessModes"
      | "identityForEnvironment"
      | "attachmentInputFailure"
    > &
      Partial<Pick<RunnerRegistry, "recheckThreadStop" | "readBackgroundWork">>;
    readonly placeContext: Pick<PlaceContextService, "assertIncludable">;
    readonly browser: Pick<BrowserService, "announceUsage" | "assertPagesIncludable">;
    readonly onIntegrationContinuation?: () => void;
    /** What was the former main computer's when a person's message was written. */
    readonly followingWork?: Pick<FollowingWork, "inPlaceOf" | "leftInCloud">;
  };
  constructor(options: ThreadService["options"]) {
    this.options = options;
  }
  async returning(ownerId: UserId, environmentId: EnvironmentId) {
    const workspace = await this.options.workspaceFor?.(ownerId);
    return workspace?.environmentId === environmentId ? workspace.workspaceReturn : undefined;
  }
  async assertTarget(actor: ThreadActor, threadId: ThreadId) {
    const thread = await this.options.store.readTask(threadId, actor.userId);
    if (!thread)
      throw new OpensteerError({
        code: "not_found",
        message: "Task not found",
      });
    if (actor.kind !== "person") {
      const command = approvedTaskCommand(actor);
      const target =
        command?.type === "thread.start"
          ? command.parentThreadId
          : command && "threadId" in command
            ? command.threadId
            : undefined;
      if (target !== threadId) assertThreadAccess(actor, [thread]);
    }
    return thread;
  }
  async start(
    actor: ThreadActor,
    command: Command<"thread.start">,
    clientSessionId?: string,
    door?: CommandAuthority,
    platform?: Extract<EnqueueThreadInputRequest["source"], { kind: "platform" }>,
    placement?: { readonly expectedHarnessRevision?: number; readonly carried?: true },
  ) {
    const { store, commands, runners } = this.options;
    return commands.withInputAdmission(actor.userId, command.idempotencyKey, async () => {
      const { content, origin, execution, ...fields } = command;
      const { nativeModelId: _nativeId, ...requestedModel } = execution?.modelSelection ?? {};
      const payload = {
        ...fields,
        ...(execution ? { execution: { ...execution, modelSelection: requestedModel } } : {}),
      };
      const source =
        actor.kind === "person"
          ? (platform ?? {
              kind: "human" as const,
              ...(clientSessionId ? { clientSessionId } : {}),
              ...(origin ? { origin } : {}),
            })
          : messageSource(actor, command.idempotencyKey);
      const authority = actor.kind === "person" ? undefined : doorAuthority(actor, door);
      const request = {
        createdBy: actor.userId,
        idempotencyKey: command.idempotencyKey,
        payload,
        ...(authority ? { authority } : {}),
        message: {
          source,
          content,
          ...(execution
            ? {
                execution,
                validateExecution: await this.executionCheck(
                  execution.modelSelection,
                  placement?.carried,
                ),
              }
            : {}),
          validateNewAttachmentInput: this.attachmentCheck(content),
        },
      };
      let creation: Parameters<OpensteerStore["createThread"]>[0] | undefined;
      let inItsPlace: AccountInPlace | null = null;
      let notPicked = false;
      if (!(await store.hasAcceptedThreadInput(actor.userId, command.idempotencyKey))) {
        const id = command.threadId ?? createId("thread");
        const moved = await this.movedAlong(actor, command);
        inItsPlace = moved && moved.inItsPlace;
        const placed = await this.placeNewTask(
          actor,
          moved ? { ...command, ...moved.place } : command,
        );
        const { environmentId, selection, accessMode, account } = placed;
        notPicked = placed.notPicked;
        if (!request.message.validateExecution)
          assertAccessModeEnforceable(
            runners,
            environmentId,
            account.driverKind,
            accessMode,
            store.company.policy,
          );
        const devices = content.filter(
          (part) => part.type === "computer-app" || part.type === "phone",
        );
        if (devices.length)
          await this.options.placeContext.assertIncludable({
            ownerId: actor.userId,
            threadId: id,
            parts: devices,
          });
        creation = {
          ...(placement?.expectedHarnessRevision !== undefined
            ? { expectedHarnessRevision: placement.expectedHarnessRevision }
            : {}),
          createdBy: actor.userId,
          id,
          idempotencyKey: command.idempotencyKey,
          ...(authority ? { authority } : {}),
          environmentId,
          accessMode,
          harnessInstanceId: account.id,
          modelSelection: request.message.validateExecution
            ? request.message.validateExecution(
                environmentId,
                account,
                accessMode,
                await store.getHarnessCatalog(environmentId, account.id),
                moved !== null,
              ).modelSelection
            : selection.modelSelection,
          ...(command.folder ? { folder: command.folder } : {}),
          ...(command.groupId ? { groupId: command.groupId } : {}),
          ...(command.chat ? { chat: true } : {}),
          ...(command.parentThreadId ? { parentThreadId: command.parentThreadId } : {}),
          title:
            command.title ??
            provisionalThreadTitle(
              content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n"),
            ),
          ...(!command.title ? { generateTitle: true } : {}),
        };
      }
      const pages = content.filter((part) => part.type === "browser-page");
      const result = await commands.startThread({
        ...request,
        ...(inItsPlace || notPicked
          ? {
              message: {
                ...request.message,
                ...(inItsPlace ? { inItsPlace } : {}),
                ...(notPicked ? { notPicked } : {}),
              },
            }
          : {}),
        ...(creation ? { creation } : {}),
        ...(pages.length
          ? {
              validatePages: (transaction, threadId) =>
                this.options.browser.assertPagesIncludable(
                  { ownerId: actor.userId, threadId, pages },
                  transaction,
                ),
            }
          : {}),
      });
      if (result.browserUsage) this.options.browser.announceUsage(result.browserUsage);
      const { thread, asOfSequence, input, message, run, wasDuplicate } = result;
      return { type: command.type, thread, asOfSequence, input, message, run, wasDuplicate };
    });
  }
  /**
   * A new task that a person's device kept until Opensteer had left the computer it was written
   * for goes to the main computer, like the tasks that were there. One that names no computer was
   * for the main one, whichever that is; and on a Cloud Computer nothing starts any more. Any other
   * computer is one the person can still choose, and stays chosen, as a folder there does.
   */
  private async movedAlong(actor: ThreadActor, command: Command<"thread.start">) {
    const { followingWork, runners, store } = this.options;
    const { execution, folder } = command;
    if (actor.kind !== "person" || !followingWork || !execution) return null;
    const environmentId =
      command.environmentId ??
      (await store.getHarnessInstance(execution.harnessInstanceId))?.environmentId;
    if (!environmentId) return null;
    const inOwnFolder = !!folder && isAbsoluteThreadFolder(folder);
    const forTheMainOne =
      !command.environmentId &&
      !inOwnFolder &&
      (await store.getEnvironment(environmentId))?.kind !== "main";
    if (
      !forTheMainOne &&
      (runners.takesWork(environmentId) ||
        !(await followingWork.leftInCloud(actor.userId, environmentId)))
    )
      return null;
    if (inOwnFolder)
      throw new OpensteerError({
        code: "conflict",
        reason: "folder-left-in-cloud",
        message:
          "The folder chosen for this task stayed on the Cloud Computer. Choose another one.",
      });
    const inItsPlace = await followingWork.inPlaceOf(execution.harnessInstanceId);
    const harnessInstanceId = requireAccountInPlace(inItsPlace);
    return {
      inItsPlace,
      place: {
        environmentId: inItsPlace!.environmentId,
        execution: { ...execution, harnessInstanceId },
      },
    };
  }
  /** Where a new task runs, on what and in which mode, refused where it could not. */
  private async placeNewTask(
    actor: ThreadActor,
    command: Pick<
      Command<"thread.start">,
      "environmentId" | "execution" | "folder" | "parentThreadId" | "picked"
    >,
  ) {
    const { store, runners } = this.options;
    const parent = command.parentThreadId
      ? await this.assertTarget(actor, command.parentThreadId)
      : null;
    const harness = command.execution
      ? await store.getHarnessInstance(command.execution.harnessInstanceId)
      : null;
    const environmentId =
      command.environmentId ??
      harness?.environmentId ??
      parent?.environmentId ??
      (await store.listEnvironments()).find((e) => e.kind === "main")?.id;
    if (!environmentId)
      throw new OpensteerError({
        code: "not_found",
        message: "The computer chosen for this work no longer exists",
      });
    // Under a company a task may start on what the Home puts first there, or uses while the
    // person's own choice may not run. That is not their choice, and the app says so.
    const notPicked = command.picked === false && store.company.current !== null;
    const selection =
      command.execution ?? (await newTaskSelection(store, actor.userId, environmentId));
    if (!selection)
      throw new OpensteerError({
        code: "conflict",
        message: "No AI account can run a task on this computer yet.",
      });
    const accessMode =
      command.execution?.accessMode ??
      (actor.kind === "person"
        ? (parent?.accessMode ??
          selection.accessMode ??
          (await store.getExecutionPreferences(actor.userId)).accessMode)
        : actor.accessMode);
    const approved = actor.kind !== "person" ? approvedTaskCommand(actor) : undefined;
    const start = approved?.type === "thread.start" ? approved : undefined;
    if (
      actor.kind !== "person" &&
      start?.execution?.accessMode !== accessMode &&
      !threadAccessModeAtMost(accessMode, actor.accessMode)
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "New work must not exceed the caller’s approved access mode",
      });
    if (start?.folder !== command.folder) assertTaskFolderAccess(actor, command.folder);
    const account = harness ?? (await store.getHarnessInstance(selection.harnessInstanceId));
    if (!account?.enabled || account.environmentId !== environmentId)
      throw new OpensteerError({
        code: "conflict",
        message: "AI engine is unavailable on this computer",
      });
    if (
      command.folder &&
      !isAbsoluteThreadFolder(command.folder) &&
      (await store.getEnvironment(environmentId))?.kind !== "main"
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "A folder given by a relative path works only on the main computer",
      });
    if (!runners.takesWork(environmentId)) {
      const notice = actor.kind !== "person" && (await this.returning(actor.userId, environmentId));
      throw new OpensteerError({
        code: "conflict",
        message: notice
          ? `${returnHint(notice)} Wait until the computer reconnects before trying again.`
          : "The computer chosen for this work isn’t connected",
        retryable: true,
      });
    }
    if (!runners.canRunHarness(environmentId, account.driverKind))
      throw new OpensteerError({
        code: "conflict",
        message: "The selected AI engine is not available where this work will run",
      });
    return { environmentId, selection, accessMode, account, notPicked };
  }
  /** Opens a task with no message yet, as released apps do before they send the first one. */
  async create(userId: UserId, command: Command<"thread.create">) {
    const { store, commands } = this.options;
    const actor = { kind: "person", userId } as const;
    const parent = command.parentThreadId
      ? await this.assertTarget(actor, command.parentThreadId)
      : null;
    const accessMode = command.accessMode ?? parent?.accessMode ?? DEFAULT_THREAD_ACCESS_MODE;
    const { harnessInstanceId, modelSelection } = command;
    const input = {
      accessMode,
      createdBy: userId,
      environmentId: command.environmentId,
      harnessInstanceId,
      idempotencyKey: command.idempotencyKey,
      modelSelection,
      title: command.title,
      ...(command.folder ? { folder: command.folder } : {}),
      ...(command.generateTitle ? { generateTitle: true as const } : {}),
      ...(command.groupId ? { groupId: command.groupId } : {}),
      ...(command.parentThreadId ? { parentThreadId: command.parentThreadId } : {}),
    };
    const existing = await store.findThreadCreationByIdempotency(input);
    if (existing) return { ...existing, type: command.type };
    const { environmentId, account } = await this.placeNewTask(actor, {
      environmentId: command.environmentId,
      execution: { accessMode, harnessInstanceId, modelSelection },
      ...(command.folder ? { folder: command.folder } : {}),
      ...(command.parentThreadId ? { parentThreadId: command.parentThreadId } : {}),
    });
    const check = await this.executionCheck(modelSelection);
    const catalog = await store.getHarnessCatalog(environmentId, account.id);
    const created = await commands.createThread({
      ...input,
      modelSelection: check(environmentId, account, accessMode, catalog).modelSelection,
    });
    return { ...created, type: command.type };
  }
  private async executionCheck(
    selection: ModelSelection,
    carried = false,
  ): Promise<NonNullable<EnqueueThreadInputRequest["validateExecution"]>> {
    const { store, runners } = this.options;
    const access = await store.getModelAccess();
    return (environmentId, account, mode, recorded, movedAlong = false) => {
      // Read inside the send's own transaction, so not through the store's view yet.
      const catalog =
        recorded && (store.harnessCatalogView?.now(environmentId, recorded) ?? recorded);
      return {
        accessModes: assertAccessModeEnforceable(
          runners,
          environmentId,
          account.driverKind,
          mode,
          store.company.policy,
        ),
        modelSelection: carried
          ? selection
          : movedAlong && catalog?.status !== "ready"
            ? allowedModelSelection(selection, access(account))
            : assertModelSelectionAvailable(catalog ?? undefined, selection, access(account))
                .modelSelection,
      };
    };
  }
  private attachmentCheck(
    content: Command<"thread.start">["content"],
  ): NonNullable<EnqueueThreadInputRequest["validateNewAttachmentInput"]> {
    return (selection) => {
      const failure = this.options.runners.attachmentInputFailure({ content, ...selection });
      if (failure) throw new OpensteerError({ code: "conflict", message: failure });
    };
  }
  async sendMessage(
    actor: ThreadActor,
    command: Command<"thread.sendMessage">,
    clientSessionId?: string,
    door?: CommandAuthority,
  ) {
    return this.options.commands.withInputAdmission(
      actor.userId,
      command.idempotencyKey,
      async () => {
        if (
          command.content.some(isPlaceContentPart) &&
          !(await this.options.store.hasAcceptedThreadInput(actor.userId, command.idempotencyKey))
        ) {
          const thread = await this.options.store.readTask(command.threadId, actor.userId);
          if (!thread)
            throw new OpensteerError({
              code: "not_found",
              message: "Task not found",
            });
          await this.options.placeContext.assertIncludable({
            ownerId: actor.userId,
            parts: command.content,
            threadId: thread.id,
          });
        }
        const inItsPlace =
          actor.kind === "person" &&
          command.execution &&
          (await this.options.followingWork?.inPlaceOf(command.execution.harnessInstanceId));
        const result = await this.sendInput(
          actor,
          {
            ...(inItsPlace ? { inItsPlace } : {}),
            ...(command.quotedMessageId
              ? {
                  quotedMessageId: command.quotedMessageId,
                }
              : {}),
            ...(command.compaction ? { compaction: command.compaction } : {}),
            content: command.content,
            idempotencyKey: command.idempotencyKey,
            policy: command.delivery,
            ...(this.options.requestResponseVault
              ? {
                  sealDecline: (response, binding) =>
                    sealRequestResponse(this.options.requestResponseVault!, response, binding),
                }
              : {}),
            ...(command.execution
              ? {
                  execution: command.execution,
                  validateExecution: await this.executionCheck(command.execution.modelSelection),
                }
              : {}),
            ...(command.freshContext !== undefined ? { freshContext: command.freshContext } : {}),
            requestedBy: actor.userId,
            source:
              actor.kind === "person"
                ? {
                    kind: "human",
                    ...(clientSessionId ? { clientSessionId } : {}),
                    ...(command.origin ? { origin: command.origin } : {}),
                  }
                : messageSource(actor, command.idempotencyKey),
            threadId: command.threadId,
            validateNewAttachmentInput: this.attachmentCheck(command.content),
          },
          undefined,
          door,
        );
        // The message's transaction credited its pages to the conversation.
        if (result.browserUsage) this.options.browser.announceUsage(result.browserUsage);
        return {
          input: result.input,
          message: result.message,
          run: result.run,
          type: command.type,
          wasDuplicate: result.wasDuplicate,
        };
      },
    );
  }
  async configure(
    actor: ThreadActor,
    command: Command<"thread.execution.update">,
    door?: CommandAuthority,
  ) {
    const thread = await this.assertTarget(actor, command.threadId);
    const harness = await this.options.store.getHarnessInstance(command.harnessInstanceId);
    if (!harness?.enabled || harness.environmentId !== thread.environmentId) {
      throw new OpensteerError({
        code: "conflict",
        message: "AI engine is unavailable",
      });
    }
    // The Thread keeps its access mode across an engine change, so the
    // engine it lands on must be one that can keep that promise.
    assertAccessModeEnforceable(
      this.options.runners,
      thread.environmentId,
      harness.driverKind,
      thread.accessMode,
      this.options.store.company.policy,
    );
    const available = assertModelSelectionAvailable(
      (await this.options.store.getHarnessCatalog(thread.environmentId, harness.id)) ?? undefined,
      command.modelSelection,
      (await this.options.store.getModelAccess())(harness),
    );
    const updated = await this.options.commands.updateThreadExecutionSelection({
      ...(actor.kind === "person"
        ? {}
        : {
            authority: doorAuthority(actor, door),
          }),
      idempotencyKey: command.idempotencyKey,
      continuationIdentity: available.catalog.continuationIdentity,
      harnessInstanceId: command.harnessInstanceId,
      modelSelection: available.modelSelection,
      requestedBy: actor.userId,
      ...(command.continuation ? { startsFresh: true as const } : {}),
      threadId: command.threadId,
    });
    if (
      thread.harnessInstanceId !== command.harnessInstanceId &&
      this.options.store.requests?.mayNeedHomeAuth(thread.harnessInstanceId)
    ) {
      const { requests } = await this.options.store.requests.settleHomeAuthForHarness(
        thread.harnessInstanceId,
        {
          threadId: command.threadId,
          switchedToHarnessLabel: harness.name || harness.driverKind,
        },
      );
      if (requests.length > 0) this.options.onIntegrationContinuation?.();
    }
    return {
      ...updated,
      type: command.type,
    };
  }
  async sendInput(
    actor: ThreadActor,
    input: EnqueueThreadInputRequest,
    admission?: ThreadMutationAdmission,
    door?: CommandAuthority,
  ) {
    if (
      actor.kind !== "person" &&
      (actor.kind !== "connection" || input.policy === "steer" || input.execution)
    )
      await this.assertTarget(actor, input.threadId);
    const authority = actor.kind === "person" ? undefined : doorAuthority(actor, door);
    const request = {
      ...input,
      ...(authority && !admission ? { authority } : {}),
    };
    return admission
      ? this.options.commands.enqueueAdmittedThreadInput({
          input: request,
          // The Run's or program's own admission carries the door's, to run at commit (A3).
          admission: {
            ...admission,
            request: {
              ...admission.request,
              ...(authority?.admit ? { commandAdmit: authority.admit } : {}),
            },
          } as ThreadMutationAdmission,
        })
      : this.options.commands.enqueueThreadInput(request);
  }
  async edit(
    actor: ThreadActor,
    command: Command<"thread.input.edit">,
    session: { readonly id: AuthSessionId; readonly deviceLabel: string },
  ) {
    if (actor.kind !== "person")
      throw new OpensteerError({
        code: "forbidden",
        message: "Only the owner can edit waiting inputs.",
      });
    const result = await this.options.commands.editThreadInput({
      ...command,
      validateNewAttachmentInput: this.attachmentCheck(command.content),
      requestedBy: actor.userId,
      sessionId: session.id,
      deviceLabel: session.deviceLabel,
    });
    return { message: result.message, edit: result.edit };
  }
  async lease(
    actor: ThreadActor,
    command: Command<
      "thread.input.lease.take" | "thread.input.lease.renew" | "thread.input.lease.release"
    >,
    session: { readonly id: AuthSessionId; readonly deviceLabel: string },
  ) {
    if (actor.kind !== "person")
      throw new OpensteerError({
        code: "forbidden",
        message: "Only the owner can edit waiting inputs.",
      });
    const identity = {
      threadId: command.threadId,
      messageId: command.messageId,
      requestedBy: actor.userId,
      sessionId: session.id,
      deviceLabel: session.deviceLabel,
    };
    switch (command.type) {
      case "thread.input.lease.take": {
        const result = await this.options.commands.takeThreadInputLease({
          ...identity,
          leaseId: command.leaseId,
          takeOver: command.takeOver,
        });
        return { type: command.type, lease: result.lease, revision: result.revision };
      }
      case "thread.input.lease.renew": {
        const result = await this.options.commands.renewThreadInputLease({
          ...identity,
          leaseId: command.leaseId,
        });
        return { type: command.type, lease: result.lease };
      }
      case "thread.input.lease.release":
        await this.options.commands.releaseThreadInputLease({
          ...identity,
          ...(command.leaseId ? { leaseId: command.leaseId } : {}),
        });
        return { type: command.type };
    }
  }
  async resume(
    actor: ThreadActor,
    command: Command<"thread.inputQueue.resume">,
    door?: CommandAuthority,
  ) {
    if (actor.kind !== "person") await this.assertTarget(actor, command.threadId);
    const result = await this.options.commands.resumeThreadInputQueue({
      ...command,
      requestedBy: actor.userId,
      ...(actor.kind === "person"
        ? {}
        : {
            authority: doorAuthority(actor, door),
          }),
    });
    return {
      thread: result.thread,
      asOfSequence: result.asOfSequence,
    };
  }
  async setLimitRecovery(
    actor: ThreadActor,
    command: Command<"thread.limitRecovery.set">,
    door?: CommandAuthority,
  ) {
    if (actor.kind !== "person") await this.assertTarget(actor, command.threadId);
    const result = await this.options.commands.setThreadLimitRecovery({
      ...command,
      requestedBy: actor.userId,
      ...(actor.kind === "person"
        ? {}
        : {
            authority: doorAuthority(actor, door),
          }),
    });
    return {
      thread: result.thread,
      asOfSequence: result.asOfSequence,
    };
  }
  /** Ends what a task left running. Its computer is told now, or when it is back. */
  async stopBackgroundWork(
    actor: ThreadActor,
    { threadId }: Command<"thread.backgroundWork.stop">,
    door?: CommandAuthority,
  ): Promise<void> {
    await this.assertTarget(actor, threadId);
    if (actor.kind !== "person" && !isCommandAuthority(door))
      throw new OpensteerError({
        code: "internal",
        message: "Stopping background work needs command authority",
      });
    await this.options.store.stopBackgroundWork({
      requestedBy: actor.userId,
      threadId,
      identity: door?.identity,
    });
  }

  /** The latest output of what a task left running, asked of its computer. */
  async readBackgroundWork(
    actor: ThreadActor,
    threadId: ThreadId,
    signal: AbortSignal,
  ): Promise<BackgroundWorkOutput[]> {
    const thread = await this.assertTarget(actor, threadId);
    return (
      (await this.options.runners.readBackgroundWork?.(thread.environmentId, thread.id, signal)) ??
      []
    );
  }

  async recheckThreadStop(
    actor: ThreadActor,
    command: Command<"thread.stop.recheck">,
    signal: AbortSignal,
  ): Promise<{ readonly proven: boolean }> {
    const thread = await this.assertTarget(actor, command.threadId);
    const identity = this.options.runners.identityForEnvironment(thread.environmentId);
    if (!identity || !this.options.runners.recheckThreadStop) {
      throw new OpensteerError({
        code: "runner_offline",
        message: "That device is offline",
      });
    }
    const unconfirmed = await this.options.store.readThreadUnconfirmedStop(thread.id);
    if (
      unconfirmed &&
      (unconfirmed.runnerId !== identity.runnerId || unconfirmed.runnerBootId !== identity.bootId)
    ) {
      // A Runner from a different boot has no record of the held attempt: confirm ONLY
      // when its own start verified earlier-boot containment or the machine rebooted.
      const proven = earlierBootProvenContained({
        attemptRunnerId: unconfirmed.runnerId,
        attemptRunnerBootId: unconfirmed.runnerBootId,
        attemptMachineBootId: unconfirmed.machineBootId,
        currentRunnerId: identity.runnerId,
        currentRunnerBootId: identity.bootId,
        currentMachineBootId: identity.machineBootId ?? null,
        earlierBootsContained: identity.capabilities.includes("earlier-boots-contained-v1"),
      });
      if (!proven) return { proven: false };
      await this.options.store.confirmThreadUnconfirmedStop(thread.id, unconfirmed.runId);
      return { proven: true };
    }
    const result = await this.options.runners.recheckThreadStop(
      thread.environmentId,
      thread.id,
      signal,
    );
    if (result.proven) {
      await this.options.store.clearThreadStartHold(thread.id);
    }
    return result;
  }
  async steer(
    actor: ThreadActor,
    command: Command<"thread.input.steer">,
    sessionId?: AuthSessionId,
    door?: CommandAuthority,
  ) {
    await this.assertTarget(actor, command.threadId);
    const result = await this.options.commands.steerThreadInput({
      ...command,
      ...(sessionId ? { sessionId } : {}),
      requestedBy: actor.userId,
      ...(actor.kind === "person"
        ? {}
        : {
            authority: doorAuthority(actor, door),
          }),
    });
    return {
      input: result.input,
    };
  }
  async cancel(
    actor: ThreadActor,
    command: Command<"thread.input.cancel">,
    sessionId?: AuthSessionId,
    door?: CommandAuthority,
  ) {
    if (actor.kind !== "person") await this.assertTarget(actor, command.threadId);
    const result = await this.options.commands.cancelThreadInput({
      ...command,
      ...(sessionId ? { sessionId } : {}),
      requestedBy: actor.userId,
      ...(actor.kind === "person"
        ? {}
        : {
            authority: door ? doorAuthority(actor, door) : threadCallerAuthority(actor),
          }),
    });
    return {
      input: result.input,
    };
  }
  async move(
    actor: ThreadActor,
    command: Command<"thread.input.move">,
    sessionId?: AuthSessionId,
    door?: CommandAuthority,
  ) {
    if (actor.kind !== "person") await this.assertTarget(actor, command.threadId);
    await this.options.commands.moveThreadInput({
      ...command,
      ...(sessionId ? { sessionId } : {}),
      requestedBy: actor.userId,
      ...(actor.kind === "person"
        ? {}
        : {
            authority: doorAuthority(actor, door),
          }),
    });
    return {};
  }
  async write(
    actor: AgentCaller,
    command: {
      threadId: ThreadId;
      idempotencyKey: string;
    } & (
      | {
          action: "rename";
          title: string;
        }
      | {
          action: "done" | "reopen";
        }
    ),
    door?: CommandAuthority,
  ) {
    await this.assertTarget(actor, command.threadId);
    const input = {
      ...command,
      requestedBy: actor.userId,
      authority: doorAuthority(actor, door),
    };
    switch (command.action) {
      case "rename":
        return {
          ...(await this.options.commands.renameThread({
            ...input,
            title: command.title,
          })),
          doneWhenRunEnds: false,
        };
      default:
        return this.options.commands.setThreadDone({
          ...input,
          done: command.action === "done",
        });
    }
  }
  /** Repair a Stop committed before its sweep, or a queue held across a previous Resume. */
  async recoverAgentStops(
    database: OpensteerStore["database"],
    watchStop?: (userId: UserId, connectionId: string, stoppedAt: Date) => Promise<void>,
  ) {
    const stopped = await database
      .selectFrom("agentConnections")
      .select(["id", "userId"])
      .where("stoppedAt", "is not", null)
      .where("revokedAt", "is", null)
      // A plugin stopped with its parent belongs to the parent's sweep and count.
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("agentConnections as parent")
              .select("parent.id")
              .whereRef("parent.id", "=", "agentConnections.parentConnectionId")
              .whereRef("parent.stoppedAt", "=", "agentConnections.stoppedAt"),
          ),
        ),
      )
      .orderBy("id")
      .execute();
    for (const { id, userId } of stopped) {
      const stop = await stopAgent(database, {
        userId,
        connectionId: AgentConnectionIdSchema.parse(id),
      });
      if (stop.stoppedAt) await watchStop?.(userId, id, stop.stoppedAt);
      await this.stopTasksWith(userId, "recovery", stop);
    }
    await refreshAgentQueues(database);
  }

  /** Work winding down may have started another task during the sweep. A task
   * already asked to stop may still be waiting for its computer. */
  async stopTasksWith(
    userId: UserId,
    key: string,
    source:
      | { connectionIds: readonly string[]; stoppedAt: Date | null }
      | { threadIds: readonly ThreadId[] },
  ) {
    const agentStop =
      "connectionIds" in source && source.stoppedAt
        ? { connectionId: source.connectionIds[0]!, stoppedAt: source.stoppedAt }
        : undefined;
    if ("connectionIds" in source && !agentStop) return;
    const stopKey = agentStop
      ? `agent-stop:${agentStop.connectionId}:${agentStop.stoppedAt.toISOString()}`
      : key;
    const seen = new Set<ThreadId>();
    for (;;) {
      const tasks =
        "threadIds" in source
          ? source.threadIds
          : await this.options.store.activeAgentTasks(userId, source.connectionIds);
      const before = seen.size;
      for (const threadId of tasks) {
        if (seen.has(threadId)) continue;
        seen.add(threadId);
        await this.stopTask(
          { kind: "person", userId, agentStop },
          {
            type: "thread.stop",
            threadId,
            idempotencyKey: `stop-with:${createHash("sha256").update(`${stopKey}\0${threadId}`).digest("base64url")}`,
          },
        ).catch((error: unknown) =>
          console.warn("A task could not be stopped with its agent or its computer", {
            threadId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      if ("threadIds" in source || seen.size === before) break;
    }
  }

  async stopTask(actor: ThreadActor, command: Command<"thread.stop">, door?: CommandAuthority) {
    if (actor.kind !== "person" && (!door || !isCommandAuthority(door)))
      throw new OpensteerError({
        code: "internal",
        message: "An agent's task stop goes through the command door",
      });
    return this.options.commands.stopTask({
      ...command,
      requestedBy: actor.userId,
      subject: door?.subject ?? { kind: "person" },
      ...(door?.approved ? { readmit: door.approved } : {}),
      ...(actor.kind === "person" && actor.agentStop ? { agentStop: actor.agentStop } : {}),
      authoritySource: door?.identity.authoritySource ?? {
        kind: "user-session",
        userId: actor.userId,
        ...(actor.kind === "person" && actor.agentStop
          ? {
              stoppedWithAgent: true,
              stoppedByConnection: actor.agentStop.connectionId,
              agentStoppedAt: actor.agentStop.stoppedAt.toISOString(),
            }
          : {}),
      },
    });
  }
  async interrupt(actor: ThreadActor, command: Command<"run.interrupt">, door?: CommandAuthority) {
    if (actor.kind !== "person") await this.assertTarget(actor, command.threadId);
    const result = await this.options.commands.sendControl({
      ...command,
      requestedBy: actor.userId,
      ...(actor.kind === "person"
        ? {}
        : { authority: door ? doorAuthority(actor, door) : threadCallerAuthority(actor) }),
    });
    return {
      wasDuplicate: result.wasDuplicate,
    };
  }
}
interface AvailableModelSelection {
  readonly catalog: Extract<
    HarnessInstanceCatalog,
    {
      readonly status: "ready";
    }
  >;
  /** The choice as the Host stores it. */
  readonly modelSelection: ModelSelection;
}

/**
 * A Thread's access mode is a promise about what its Runs may do without
 * asking, and only the engine can keep it. The driver's own declaration — the
 * same advertisement `harness.create` validates a source against — is the
 * authority; the Host carries no list of its own and never quietly substitutes
 * a mode the engine does support. Silence (an away work location, a driver that
 * cannot run) is not a declaration, so nothing is refused on it: that Thread is
 * already blocked from running by the checks that care about reachability.
 *
 * Answers with the modes work may have there, the company's ceiling included.
 */
export function assertAccessModeEnforceable(
  runners: Pick<RunnerRegistry, "harnessAccessModes">,
  environmentId: EnvironmentId,
  driverKind: HarnessId,
  accessMode: ThreadAccessMode,
  company: CompanyPolicy | null,
): readonly ThreadAccessMode[] {
  const advertised = runners.harnessAccessModes(environmentId, driverKind);
  const ceiling = company?.access ?? null;
  const offered = (advertised ?? []).filter(
    (mode) => !ceiling || threadAccessModeAtMost(mode, ceiling),
  );
  if (enforceableAccessMode(advertised, accessMode, ceiling)) return offered;
  if (company && !offered.length) throw notAllowedByCompany(notAllowedBy(company));
  throw new OpensteerError({
    code: "bad_request",
    message: `${harnessDriverLabel(driverKind)} cannot enforce the ${accessMode} access mode. Available modes: ${offered.join(", ")}`,
  });
}

/** What can be said of a selection before its account has said which models it has. */
function allowedModelSelection(selection: ModelSelection, access: ModelAccess) {
  const answer = usable({ ...access, model: selection });
  if (!answer.ok) throw new OpensteerError({ code: "conflict", message: answer.reason });
  return storedModelSelection(selection, undefined);
}

/**
 * Admits a choice just made against this account's catalog, and hands it back
 * as the Host stores it: under the id and native id the catalog gives it.
 */
export function assertModelSelectionAvailable(
  catalog: HarnessInstanceCatalog | undefined,
  selection: ModelSelection,
  access: ModelAccess,
): AvailableModelSelection {
  if (!catalog) {
    throw new OpensteerError({
      code: "conflict",
      message: "The selected AI engine has not reported its available models",
      retryable: true,
    });
  }
  if (catalog.status !== "ready") {
    throw new OpensteerError({
      code: "conflict",
      message: catalog.detail,
      retryable: isRetryableHarnessCatalogStatus(catalog.status),
    });
  }
  const match = matchModelSelection(catalog.models, selection, "new", access);
  if (match.kind === "model-unavailable")
    throw new OpensteerError({ code: "conflict", message: match.reason });
  if (match.kind === "option-unavailable") {
    throw new OpensteerError({
      code: "conflict",
      message: modelOptionUnavailableMessage(match),
    });
  }
  return {
    catalog,
    modelSelection: storedModelSelection(match.selection, match.model),
  };
}

/**
 * An agent's task write is a command the door admitted (rule 2, A3): it carries the door's
 * authority, whose last admission runs in the write's own transaction. Without it, it is refused.
 */
export function doorAuthority(actor: AgentCaller, door: CommandAuthority | undefined) {
  if (!door || !isCommandAuthority(door))
    throw new OpensteerError({
      code: "internal",
      message: "An agent's task write goes through the command door",
    });
  // Admitted again at commit where what the door read can change before the write: a lineage
  // under a connection (its grant, its standing). Your own agents' mode is read again by the
  // store's own caller check, and a task's lineage never changes, so they pay nothing more (rule
  // 7). Once per transaction, however often the store checks its caller.
  const admit = door.identity.admit;
  if (!admit || !callerLineage(actor)) return threadCallerAuthority(actor);
  const admitted = new WeakSet<object>();
  const authority = threadCallerAuthority(actor);
  const command = door.approved && door.caller === actor ? approvedTaskCommand(actor) : undefined;
  const approved =
    authority.kind === "connection" && command
      ? {
          threadId: "threadId" in command ? command.threadId : undefined,
          accessMode:
            command.type === "thread.start" || command.type === "thread.sendMessage"
              ? command.execution?.accessMode
              : command.type === "thread.access.update"
                ? command.accessMode
                : undefined,
          idempotencyKey: door.identity.idempotencyKey,
        }
      : undefined;
  return {
    ...authority,
    ...(approved ? { approved } : {}),
    admit: async (transaction: Parameters<typeof admit>[0]) => {
      if (admitted.has(transaction)) return;
      admitted.add(transaction);
      await admit(transaction);
    },
  };
}

export function returnHint(notice: WorkspaceReturn) {
  if (notice.reason === "checking") return "Checking whether the computer will be back.";
  return `${workspaceReturnLabel({ ...notice, quiet: undefined })}. Expected back around ${notice.expectedAt}.`;
}
