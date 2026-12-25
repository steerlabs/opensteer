import type { PersonMessageInput, PersonMessageResult } from "@opensteer/database";
import { OpensteerError } from "@opensteer/core";
import type {
  Sequence,
  EnvironmentId,
  ThreadAccessMode,
  Thread,
  ThreadId,
  UserId,
} from "@opensteer/core";
import type {
  OpensteerStore,
  CommandRow,
  AdmittedThreadDelegationRequest,
  AdmittedThreadInputRequest,
  CancelledThreadInput,
  CancelThreadInputRequest,
  DelegatedThreadResult,
  DelegateThreadRequest,
  EnqueuedThreadInput,
  EnqueueThreadInputRequest,
  MovedThreadInput,
  MoveThreadInputRequest,
  SteerThreadInputRequest,
  RunnerControlInput,
  RunningFiringRef,
} from "@opensteer/database";
import { KeyedAdmissionQueue } from "./admission-queue.js";

/** How many times stopping a task re-fences a tree that grew meanwhile. */
const maxCancelRounds = 8;
interface CommandServiceOptions {
  readonly store: OpensteerStore;
  readonly admission: KeyedAdmissionQueue;
  /** A durable execution was accepted, so dispatch can resume immediately. */
  readonly onExecutionQueued: (environmentId: EnvironmentId | undefined) => void;
  readonly onActivity?: () => void;
  readonly onInterruptFiring?: (firing: RunningFiringRef) => void;
}
export class CommandService {
  readonly #store: OpensteerStore;
  readonly #admission: KeyedAdmissionQueue;
  readonly #onExecutionQueued: (environmentId: EnvironmentId | undefined) => void;
  readonly #onActivity: (() => void) | undefined;
  readonly #onInterruptFiring: ((firing: RunningFiringRef) => void) | undefined;
  constructor(options: CommandServiceOptions) {
    this.#store = options.store;
    this.#admission = options.admission;
    this.#onExecutionQueued = options.onExecutionQueued;
    this.#onActivity = options.onActivity;
    this.#onInterruptFiring = options.onInterruptFiring;
  }
  readonly #inputAdmissions = new Map<string, Promise<void>>();

  /** One Host owns a deployment. Coordinate external preflight with commit per input key,
   * without occupying the command queue or a database transaction while a producer answers.
   * Followers share a refusal; after success they use the store's exact replay validation.
   */
  async withInputAdmission<T>(
    requestedBy: UserId,
    idempotencyKey: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([requestedBy, idempotencyKey]);
    const pending = this.#inputAdmissions.get(key);
    if (pending) {
      await pending;
      return operation();
    }
    const result = Promise.resolve().then(operation);
    const settled = result.then(() => undefined);
    this.#inputAdmissions.set(key, settled);
    try {
      return await result;
    } finally {
      this.#inputAdmissions.delete(key);
      // The caller observes result's rejection; followers observe settled's rejection.
      void settled.catch(() => undefined);
    }
  }
  startThread(input: Parameters<OpensteerStore["startThread"]>[0]) {
    return this.#admission.execute(["personal-task-create"], byteSize(input), async () => {
      const result = await this.#store.startThread(input);
      if (!result.wasDuplicate) {
        this.#onActivity?.();
        this.#onExecutionQueued(result.thread.environmentId);
      }
      return result;
    });
  }
  createThread(input: Parameters<OpensteerStore["createThread"]>[0]) {
    return this.#admission.execute(["personal-task-create"], byteSize(input), () =>
      this.#store.createThread(input),
    );
  }
  renameThread(input: Parameters<OpensteerStore["renameThread"]>[0]): Promise<{
    readonly asOfSequence: Sequence;
    readonly thread: Thread;
  }> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.renameThread(input);
      return {
        asOfSequence: result.asOfSequence,
        thread: result.thread,
      };
    });
  }
  setThreadIcon(input: Parameters<OpensteerStore["setThreadIcon"]>[0]): Promise<{
    readonly asOfSequence: Sequence;
    readonly thread: Thread;
  }> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.setThreadIcon(input);
      return {
        asOfSequence: result.asOfSequence,
        thread: result.thread,
      };
    });
  }
  /** A task becomes a chat, or an ordinary task again. */
  setThreadChat(
    input: Parameters<OpensteerStore["setThreadChat"]>[0],
  ): ReturnType<OpensteerStore["setThreadChat"]> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), () =>
      this.#store.setThreadChat(input),
    );
  }
  /** A task goes in one of the person's groups, or out of it, where it stands in their order. */
  setThreadGroup(
    input: Parameters<OpensteerStore["setThreadGroup"]>[0],
  ): ReturnType<OpensteerStore["setThreadGroup"]> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), () =>
      this.#store.setThreadGroup(input),
    );
  }
  /** A person puts a task in their list: one personal write, admitted under that task. */
  placeThread(
    input: Parameters<OpensteerStore["placeThread"]>[0],
  ): ReturnType<OpensteerStore["placeThread"]> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), () =>
      this.#store.placeThread(input),
    );
  }
  updateThreadAccessMode(input: {
    readonly person?: true;
    readonly accessMode: ThreadAccessMode;
    readonly compared?: string | undefined;
    readonly requestedBy: UserId;
    readonly threadId: ThreadId;
  }): Promise<{
    readonly asOfSequence: Sequence;
    readonly thread: Thread;
  }> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.updateThreadAccessMode(input);
      return {
        asOfSequence: result.asOfSequence,
        thread: result.thread,
      };
    });
  }
  updateThreadExecutionSelection(
    input: Parameters<OpensteerStore["updateThreadExecutionSelection"]>[0],
  ): Promise<{
    readonly asOfSequence: Sequence;
    readonly thread: Thread;
  }> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.updateThreadExecutionSelection(input);
      return {
        asOfSequence: result.asOfSequence,
        thread: result.thread,
      };
    });
  }
  enqueueThreadInput(input: EnqueueThreadInputRequest): Promise<EnqueuedThreadInput> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.enqueueThreadInput(input);
      if (!result.wasDuplicate && input.policy !== "report") this.#onActivity?.();
      if (!result.wasDuplicate && result.command?.environmentId) {
        this.#onExecutionQueued(result.command.environmentId);
      }
      return result;
    });
  }
  takeThreadInputLease(input: Parameters<OpensteerStore["takeThreadInputLease"]>[0]) {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.takeThreadInputLease(input);
      return result;
    });
  }
  renewThreadInputLease(input: Parameters<OpensteerStore["renewThreadInputLease"]>[0]) {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), () =>
      this.#store.renewThreadInputLease(input),
    );
  }
  releaseThreadInputLease(input: Parameters<OpensteerStore["releaseThreadInputLease"]>[0]) {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.releaseThreadInputLease(input);
      this.#onExecutionQueued(undefined);
      return result;
    });
  }
  editThreadInput(input: Parameters<OpensteerStore["editThreadInput"]>[0]) {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.editThreadInput(input);
      this.#onExecutionQueued(undefined);
      return result;
    });
  }
  steerThreadInput(input: SteerThreadInputRequest): Promise<EnqueuedThreadInput> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.steerThreadInput(input);
      if (!result.wasDuplicate && result.command?.environmentId) {
        this.#onExecutionQueued(result.command.environmentId);
      }
      return result;
    });
  }
  cancelThreadInput(input: CancelThreadInputRequest): Promise<CancelledThreadInput> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.cancelThreadInput(input);
      this.#onExecutionQueued(undefined);
      return result;
    });
  }
  moveThreadInput(input: MoveThreadInputRequest): Promise<MovedThreadInput> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.moveThreadInput(input);
      this.#onExecutionQueued(undefined);
      return result;
    });
  }
  publishPersonMessage(input: PersonMessageInput): Promise<PersonMessageResult> {
    return this.#admission.execute(
      [threadKey(input.admission.sourceThreadId)],
      byteSize(input),
      async () => {
        const result = await this.#store.publishPersonMessage(input);
        return result;
      },
    );
  }
  enqueueAdmittedThreadInput(input: AdmittedThreadInputRequest): Promise<EnqueuedThreadInput> {
    return this.#admission.execute([threadKey(input.input.threadId)], byteSize(input), async () => {
      const result = await this.#store.enqueueAdmittedThreadInput(input);
      if (!result.wasDuplicate && input.input.policy !== "report") this.#onActivity?.();
      if (!result.wasDuplicate && result.command?.environmentId) {
        this.#onExecutionQueued(result.command.environmentId);
      }
      return result;
    });
  }
  resumeThreadInputQueue(input: {
    readonly authority?: import("@opensteer/database").ThreadCallerAuthority;
    readonly idempotencyKey: string;
    readonly requestedBy: UserId;
    readonly runId?: import("@opensteer/core").RunId | undefined;
    readonly threadId: ThreadId;
  }): Promise<{
    readonly asOfSequence: Sequence;
    readonly thread: Thread;
  }> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.resumeThreadInputQueue(input);
      this.#onActivity?.();
      this.#onExecutionQueued(result.thread.environmentId);
      return result;
    });
  }
  setThreadLimitRecovery(
    input: Parameters<OpensteerStore["setThreadLimitRecovery"]>[0],
  ): ReturnType<OpensteerStore["setThreadLimitRecovery"]> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.setThreadLimitRecovery(input);
      if (result.resumedImmediately) {
        this.#onActivity?.();
        this.#onExecutionQueued(result.thread.environmentId);
      }
      return result;
    });
  }
  delegateThread(input: DelegateThreadRequest): Promise<DelegatedThreadResult> {
    return this.#admission.execute(delegationKeys(input), byteSize(input), async () => {
      const result = await this.#store.delegateThread(input);
      if (!result.wasDuplicate) this.#onActivity?.();
      if (!result.wasDuplicate) this.#onExecutionQueued(result.run.environmentId);
      return result;
    });
  }
  delegateAdmittedThread(input: AdmittedThreadDelegationRequest): Promise<DelegatedThreadResult> {
    return this.#admission.execute(delegationKeys(input.input), byteSize(input), async () => {
      const result = await this.#store.delegateAdmittedThread(input);
      if (!result.wasDuplicate) this.#onActivity?.();
      if (!result.wasDuplicate) this.#onExecutionQueued(result.run.environmentId);
      return result;
    });
  }
  async cancelAssignment(
    input: Parameters<OpensteerStore["cancelAssignment"]>[0],
  ): ReturnType<OpensteerStore["cancelAssignment"]> {
    const threadIds = new Set(await this.#store.assignmentTreeThreadIds(input.assignmentId));
    // A tree that keeps growing faster than it can be fenced is refused rather
    // than chased forever; the caller may try again.
    for (let round = 0; round < maxCancelRounds; round += 1) {
      const result = await this.#admission.execute(
        [`assignment:${input.assignmentId}`, ...[...threadIds].map(threadKey)],
        byteSize(input),
        async () => {
          const current = await this.#store.assignmentTreeThreadIds(input.assignmentId);
          if (current.some((threadId) => !threadIds.has(threadId))) {
            // A delegation admitted before us may have added descendants while
            // we waited. Release our keys before acquiring the enlarged set.
            for (const threadId of current) threadIds.add(threadId);
            return null;
          }
          const cancelled = await this.#store.cancelAssignment(input);
          for (const command of cancelled.interruptCommands) {
            if (command.environmentId) this.#onExecutionQueued(command.environmentId);
          }
          return cancelled;
        },
      );
      if (result) return result;
    }
    throw new OpensteerError({
      code: "conflict",
      message: "The task kept gaining work while it was being stopped; try again",
      retryable: true,
    });
  }

  /**
   * Done stops the task and its subtasks, so like a cancel it is admitted
   * under every Thread it stops, re-fencing a set that grew while it waited.
   */
  async setThreadDone(
    input: Parameters<OpensteerStore["setThreadDone"]>[0],
  ): ReturnType<OpensteerStore["setThreadDone"]> {
    const scope = () =>
      input.done ? this.#store.doneScopeThreadIds(input.threadId) : [input.threadId];
    const threadIds = new Set(await scope());
    for (let round = 0; round < maxCancelRounds; round += 1) {
      const result = await this.#admission.execute(
        [...threadIds].map(threadKey),
        byteSize(input),
        async () => {
          const current = await scope();
          if (current.some((threadId) => !threadIds.has(threadId))) {
            for (const threadId of current) threadIds.add(threadId);
            return null;
          }
          const done = await this.#store.setThreadDone(input);
          for (const command of done.interruptCommands) {
            if (command.environmentId) this.#onExecutionQueued(command.environmentId);
          }
          for (const firing of done.runningTriggerFirings) {
            this.#onInterruptFiring?.(firing);
          }
          return done;
        },
      );
      if (result) return result;
    }
    throw new OpensteerError({
      code: "conflict",
      message: "The task kept gaining work while it was being marked Done; try again",
      retryable: true,
    });
  }
  async stopTask(input: Parameters<OpensteerStore["stopTask"]>[0]) {
    for (let round = 0; round < maxCancelRounds; round += 1) {
      const { threadIds } = await this.#store.taskStopScope(input);
      const result = await this.#admission.execute(threadIds.map(threadKey), byteSize(input), () =>
        this.#store.stopTask(input, new Set(threadIds)),
      );
      // A delegation admitted first can enlarge the tree while these keys are being acquired.
      if (!result) continue;
      for (const command of result.interruptCommands) {
        if (command.environmentId) this.#onExecutionQueued(command.environmentId);
      }
      return {
        interruptedRunIds: result.interruptedRunIds,
        stopRequested: result.stopRequested,
        ...(result.unconfirmedRunIds ? { unconfirmedRunIds: result.unconfirmedRunIds } : {}),
        wasDuplicate: result.wasDuplicate,
      };
    }
    throw new OpensteerError({
      code: "conflict",
      message: "The task kept gaining work while it was being stopped; try again",
      retryable: true,
    });
  }
  stopNode(input: import("@opensteer/database").NodeStopInput) {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.stopNode(input);
      if (!result.wasDuplicate && result.command.environmentId)
        this.#onExecutionQueued(result.command.environmentId);
      return result;
    });
  }
  sendControl(input: RunnerControlInput): Promise<{
    readonly command: CommandRow;
    readonly wasDuplicate: boolean;
  }> {
    return this.#admission.execute([threadKey(input.threadId)], byteSize(input), async () => {
      const result = await this.#store.enqueueRunnerControl(input);
      // Control commands are dispatched to a Runner, so the schema refuses to
      // enqueue one without an environment. The null branch is unreachable and
      // is left as a silence rather than a guess: nothing is nudged awake for a
      // Command nobody can claim anyway.
      const environmentId = result.command.environmentId;
      if (!result.wasDuplicate && result.command.status === "pending" && environmentId) {
        this.#onExecutionQueued(environmentId);
      }
      return result;
    });
  }
}

/** Commands for one Thread are admitted in the order they were sent. */
function threadKey(threadId: ThreadId): string {
  return `thread:${threadId}`;
}

/**
 * A delegation changes the Thread it comes from and the Thread it delegates
 * to, or creates the worker task.
 */
function delegationKeys(input: DelegateThreadRequest): readonly string[] {
  return [
    threadKey(input.origin.parentThreadId),
    input.threadId ? threadKey(input.threadId) : "personal-task-create",
  ];
}
function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
