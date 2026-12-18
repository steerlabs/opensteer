import type { AuthSessionId } from "@opensteer/core";
import {
  threadAccessModeAtMost,
  DEFAULT_THREAD_ACCESS_MODE,
  isAbsoluteThreadFolder,
  isPlaceContentPart,
  normalizeThreadFolder,
  OpensteerError,
  type UserId,
  type EnvironmentId,
  type HarnessId,
  type ThreadAccessMode,
  type ModelSelection,
  type ThreadId,
  harnessDriverLabel,
} from "@opensteer/core";
import { isRetryableHarnessCatalogStatus } from "@opensteer/harness";
import type {
  OpensteerStore,
  EnqueueThreadInputRequest,
  TaskReader,
  ThreadMutationAdmission,
} from "@opensteer/database";
import { earlierBootProvenContained, personTaskReader } from "@opensteer/database";
import type { CommandService, RunnerRegistry } from "@opensteer/orchestration";
import type { HarnessInstanceCatalog, HarnessModelDescriptor } from "@opensteer/protocol";
import {
  matchModelSelection,
  modelOptionUnavailableMessage,
  storedModelSelection,
} from "../agents/model-selection.js";
import type { HostApiCommand } from "@opensteer/protocol";
import { callerLineage, callerReader, type AgentCaller } from "../mcp/agent-caller.js";
import { threadCallerAuthority, messageSource } from "../mcp/operations.js";
import { isCommandAuthority, type CommandAuthority } from "../commands/dispatch.js";
import { write as assertThreadAccess } from "../mcp/tool-access.js";
import type { PlaceContextService } from "../computer-use/place-context-service.js";
import type { BrowserService } from "../browser/browser-service.js";
type ThreadActor =
  | {
      readonly kind: "person";
      readonly userId: UserId;
    }
  | AgentCaller;
/** The person reads as the person; an agent reads a task as its caller. */
function actorReader(actor: ThreadActor): TaskReader {
  return actor.kind === "person" ? personTaskReader : callerReader(actor);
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
  | "findThreadCreationByIdempotency"
  | "getEnvironment"
  | "getHarnessCatalog"
  | "getHarnessInstance"
  | "hasAcceptedThreadInput"
  | "readTask"
  | "readThreadUnconfirmedStop"
> & {
  readonly requests?: Pick<
    OpensteerStore["requests"],
    "mayNeedHomeAuth" | "settleHomeAuthForHarness"
  >;
};
export class ThreadService {
  readonly options: {
    readonly store: ThreadServiceStore;
    readonly commands: CommandService;
    readonly runners: Pick<
      RunnerRegistry,
      | "isAvailable"
      | "canRunHarness"
      | "harnessAccessModes"
      | "identityForEnvironment"
      | "attachmentInputFailure"
    > &
      Partial<Pick<RunnerRegistry, "recheckThreadStop">>;
    readonly placeContext: Pick<PlaceContextService, "assertIncludable">;
    readonly browser: Pick<BrowserService, "announceUsage">;
    readonly onIntegrationContinuation?: () => void;
    /** A task's usage-limit schedule, or the limit it waits on, changed. */
    readonly onUsageLimitRecoveryChanged?: () => void;
  };
  constructor(options: ThreadService["options"]) {
    this.options = options;
  }
  async assertTarget(actor: ThreadActor, threadId: ThreadId) {
    const thread = await this.options.store.readTask(actorReader(actor), threadId, actor.userId);
    if (!thread)
      throw new OpensteerError({
        code: "not_found",
        message: "Task not found",
      });
    if (actor.kind !== "person") assertThreadAccess(actor, [thread]);
    return thread;
  }
  async create(
    actor: ThreadActor,
    command: Command<"thread.create">,
    {
      placed,
      ...selection
    }: {
      readonly expectedHarnessRevision?: number;
      /** Placement a delegation already resolved; its model is carried as stored, not re-offered. */
      readonly placed?: true;
    } = {},
    door?: CommandAuthority,
  ) {
    if (
      actor.kind !== "person" &&
      command.accessMode &&
      !threadAccessModeAtMost(command.accessMode, actor.accessMode)
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "New work must not exceed the caller’s approved access mode",
      });
    const parent = command.parentThreadId
      ? await this.options.store.readTask(actorReader(actor), command.parentThreadId, actor.userId)
      : null;
    if (command.parentThreadId && !parent) {
      throw new OpensteerError({
        code: "not_found",
        message: "Parent task not found",
      });
    }
    const normalizedFolder =
      command.folder !== undefined ? normalizeThreadFolder(command.folder) : null;
    if (command.folder !== undefined && !normalizedFolder) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Folder must be a valid relative subfolder or absolute path",
      });
    }
    if (
      normalizedFolder &&
      actor.kind !== "person" &&
      isAbsoluteThreadFolder(normalizedFolder) &&
      actor.accessMode !== "full-access"
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Folders outside Agent home require full access",
      });
    }
    const input = {
      ...selection,
      ...(actor.kind === "person"
        ? {}
        : {
            authority: doorAuthority(actor, door),
          }),
      accessMode:
        command.accessMode ??
        (actor.kind === "person"
          ? (parent?.accessMode ?? DEFAULT_THREAD_ACCESS_MODE)
          : actor.accessMode),
      createdBy: actor.userId,
      environmentId: command.environmentId,
      ...(normalizedFolder ? { folder: normalizedFolder } : {}),
      ...(command.groupId ? { groupId: command.groupId } : {}),
      harnessInstanceId: command.harnessInstanceId,
      idempotencyKey: command.idempotencyKey,
      modelSelection: command.modelSelection,
      ...(command.parentThreadId
        ? {
            parentThreadId: command.parentThreadId,
          }
        : {}),
      ...(command.generateTitle
        ? {
            generateTitle: true as const,
          }
        : {}),
      title: command.title,
    } as const;
    const existing = await this.options.store.findThreadCreationByIdempotency(input);
    if (existing) {
      if (actor.kind !== "person") await this.options.commands.createThread(input);
      return {
        ...existing,
        type: command.type,
      };
    }
    const harness = await this.options.store.getHarnessInstance(command.harnessInstanceId);
    if (!harness?.enabled || harness.environmentId !== command.environmentId) {
      throw new OpensteerError({
        code: "conflict",
        message: "The selected AI engine is not available",
      });
    }
    const environment = await this.options.store.getEnvironment(command.environmentId);
    if (!environment) {
      throw new OpensteerError({
        code: "not_found",
        message: "The computer chosen for this work no longer exists",
      });
    }
    if (
      normalizedFolder &&
      !isAbsoluteThreadFolder(normalizedFolder) &&
      environment.kind !== "main"
    ) {
      throw new OpensteerError({
        code: "bad_request",
        message: "A folder given by a relative path works only on the main computer",
      });
    }
    if (!this.options.runners.isAvailable(command.environmentId)) {
      throw new OpensteerError({
        code: "conflict",
        message: "The computer chosen for this work isn’t connected",
        retryable: true,
      });
    }
    if (!this.options.runners.canRunHarness(command.environmentId, harness.driverKind)) {
      throw new OpensteerError({
        code: "conflict",
        message: "The selected AI engine is not available where this work will run",
      });
    }
    assertAccessModeEnforceable(
      this.options.runners,
      command.environmentId,
      harness.driverKind,
      input.accessMode,
    );
    const created = await this.options.commands.createThread({
      ...input,
      modelSelection: placed
        ? command.modelSelection
        : storedModelSelection(
            command.modelSelection,
            assertModelSelectionAvailable(
              (await this.options.store.getHarnessCatalog(environment.id, harness.id)) ?? undefined,
              command.modelSelection,
            ).model,
          ),
    });
    return {
      asOfSequence: created.asOfSequence,
      thread: created.thread,
      type: command.type,
      wasDuplicate: created.wasDuplicate,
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
          const thread = await this.options.store.readTask(
            actorReader(actor),
            command.threadId,
            actor.userId,
          );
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
        const result = await this.sendInput(
          actor,
          {
            ...(command.quotedMessageId
              ? {
                  quotedMessageId: command.quotedMessageId,
                }
              : {}),
            ...(command.compaction ? { compaction: command.compaction } : {}),
            content: command.content,
            idempotencyKey: command.idempotencyKey,
            policy: command.delivery ?? "queue",
            ...(command.taskModel ? { taskModel: command.taskModel } : {}),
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
            validateNewAttachmentInput: (selection) => {
              const failure = this.options.runners.attachmentInputFailure({
                content: command.content,
                ...selection,
              });
              if (failure)
                throw new OpensteerError({
                  code: "conflict",
                  message: failure,
                });
            },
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
    if (
      command.continuation &&
      !this.options.runners
        .identityForEnvironment(thread.environmentId)
        ?.capabilities.includes("native-session-continuation-v1")
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "Update Opensteer on that computer before changing this conversation’s AI engine",
      });
    }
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
    );
    const available = assertModelSelectionAvailable(
      (await this.options.store.getHarnessCatalog(thread.environmentId, harness.id)) ?? undefined,
      command.modelSelection,
    );
    const updated = await this.options.commands.updateThreadExecutionSelection({
      ...(actor.kind === "person"
        ? {}
        : {
            authority: doorAuthority(actor, door),
          }),
      ...(command.continuation
        ? {
            continuation: command.continuation,
          }
        : {}),
      idempotencyKey: command.idempotencyKey,
      continuationIdentity: available.catalog.continuationIdentity,
      harnessInstanceId: command.harnessInstanceId,
      modelSelection: storedModelSelection(command.modelSelection, available.model),
      requestedBy: actor.userId,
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
    if (thread.usageLimitResetAt || updated.thread.usageLimitResetAt)
      this.options.onUsageLimitRecoveryChanged?.();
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
    if (actor.kind !== "person" && (actor.kind !== "connection" || input.policy !== "queue"))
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
    if (!result.resumedImmediately) this.options.onUsageLimitRecoveryChanged?.();
    return {
      thread: result.thread,
      asOfSequence: result.asOfSequence,
    };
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
      authoritySource: door?.identity.authoritySource ?? {
        kind: "user-session",
        userId: actor.userId,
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
  readonly model: HarnessModelDescriptor;
}

/**
 * A Thread's access mode is a promise about what its Runs may do without
 * asking, and only the engine can keep it. The driver's own declaration — the
 * same advertisement `harness.create` validates a source against — is the
 * authority; the Host carries no list of its own and never quietly substitutes
 * a mode the engine does support. Silence (an away work location, a driver that
 * cannot run) is not a declaration, so nothing is refused on it: that Thread is
 * already blocked from running by the checks that care about reachability.
 */
export function assertAccessModeEnforceable(
  runners: Pick<RunnerRegistry, "harnessAccessModes">,
  environmentId: EnvironmentId,
  driverKind: HarnessId,
  accessMode: ThreadAccessMode,
): void {
  const advertised = runners.harnessAccessModes(environmentId, driverKind);
  if (!advertised || advertised.includes(accessMode)) return;
  throw new OpensteerError({
    code: "bad_request",
    message: `${harnessDriverLabel(driverKind)} cannot enforce the ${accessMode} access mode`,
  });
}

/**
 * Proves a selection is one this account can actually run, and hands back the
 * catalog descriptor it matched — the only place that knows the native id the
 * account's endpoint answers to.
 */
export function assertModelSelectionAvailable(
  catalog: HarnessInstanceCatalog | undefined,
  selection: ModelSelection,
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
  const match = matchModelSelection(catalog.models, selection, "refuse");
  if (match.kind === "model-unavailable") {
    throw new OpensteerError({
      code: "conflict",
      message:
        match.reason ?? "The selected model is not available in this AI engine on this Runner",
    });
  }
  if (match.kind === "option-unavailable") {
    throw new OpensteerError({
      code: "conflict",
      message: modelOptionUnavailableMessage(match),
    });
  }
  return {
    catalog,
    model: match.model,
  };
}

/**
 * An agent's task write is a command the door admitted (rule 2, A3): it carries the door's
 * authority, whose last admission runs in the write's own transaction. Without it, it is refused.
 */
function doorAuthority(actor: AgentCaller, door: CommandAuthority | undefined) {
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
  return {
    ...threadCallerAuthority(actor),
    admit: async (transaction: Parameters<typeof admit>[0]) => {
      if (admitted.has(transaction)) return;
      admitted.add(transaction);
      await admit(transaction);
    },
  };
}
