import { isResendableControlCommand } from "@opensteer/database/command-delivery";
import { personFirst } from "@opensteer/database/person-first";
import { isDatabaseUnavailable } from "@opensteer/database/connection";
import type {
  CommandId,
  EnvironmentId,
  RunId,
  RunnerId,
  ThreadId,
  TriggerId,
} from "@opensteer/core";
import { OpensteerError } from "@opensteer/core";
import type {
  BlockedCommandClaim,
  ClaimedCommand,
  CommandRow,
  OpensteerStore,
  PendingCommandRow,
} from "@opensteer/database";
import { CoalescedWake } from "@opensteer/shared/coalescedWake";
import { systemClock, type Clock } from "@opensteer/shared/clock";
/**
 * `held`: the command's work waits for something that wakes it (a paused chat that is back), not
 * for time. It goes back to pending with no backoff timer and no error, and is not listed while
 * it waits.
 */
export type DispatchDisposition = "retry" | "held" | "uncertain" | "failed";
export class CommandDispatchError extends Error {
  readonly disposition: DispatchDisposition;
  readonly provenNotStarted: boolean;
  /** Another computer it needed, whose return ends the wait. */
  readonly waitsFor: RunnerId | undefined;
  /** What a Run ended by this failed of, where that is for the person to mend. */
  readonly failureCode: "authentication_required" | undefined;
  constructor(
    message: string,
    disposition: DispatchDisposition,
    options?: {
      readonly cause?: unknown;
      readonly failureCode?: "authentication_required" | undefined;
      readonly provenNotStarted?: boolean | undefined;
      readonly waitsFor?: RunnerId | undefined;
    },
  ) {
    super(message, options);
    this.name = "CommandDispatchError";
    this.disposition = disposition;
    this.provenNotStarted = options?.provenNotStarted === true;
    this.waitsFor = options?.waitsFor;
    this.failureCode = options?.failureCode;
  }
}
export interface DurableCommandDispatcher {
  /** Whether the command can be dispatched now. */
  isAvailable(command: PendingCommandRow): boolean;
  dispatch(command: CommandRow, signal: AbortSignal): Promise<void>;
}
export interface ExecutionCoordinatorStore extends Pick<
  OpensteerStore,
  "failCommand" | "listPendingCommands" | "markSteerUnknown" | "retryCommand"
> {
  claimCommand(
    commandId: CommandId,
    dispatcherId: string,
    options?: { readonly includeBlocked?: boolean },
  ): Promise<ClaimedCommand | BlockedCommandClaim | null>;
}
interface ExecutionCoordinatorOptions {
  readonly dispatcher: DurableCommandDispatcher;
  readonly dispatcherId: string;
  /**
   * Run starts in flight, each until its Runner accepts it. It bounds start RPCs and the
   * database pool they use, never how many Runs execute at once.
   */
  readonly maxConcurrentDispatches: number;
  /** Independent bounded lane for short control RPCs targeting live Runs. */
  readonly maxConcurrentControls?: number;
  readonly maxConcurrentTriggerPrograms: number;
  readonly maxQueuedBytes: number;
  readonly maxQueuedCommands: number;
  /** Time and timers for dispatch backoff; defaults to the system clock. */
  readonly clock?: Clock;
  /** Observe a fresh listing, including an empty queue. The observer never claims work. */
  readonly onPending?: (commands: readonly PendingCommandRow[], signal: AbortSignal) => void;
  readonly onDispatchError?: (error: unknown, command: CommandRow) => void;
  /** The retry delay after a failed read or claim. */
  readonly pollIntervalMs?: number;
  readonly store: ExecutionCoordinatorStore;
}
interface QueueEntry {
  readonly bytes: number;
  command: PendingCommandRow;
}
interface DispatchBackoff {
  attempts: number;
  /** How many of those were errors the Host did not expect. */
  unexpected: number;
  nextEligibleAt: number;
  /** When it was last recorded, on the coordinator's own count of rejections. */
  recorded: number;
  waitsFor?: RunnerId | undefined;
}
const dispatchBackoffBaseMs = 1_000;
/**
 * Run starts in flight to one environment, each until its Runner accepts it. It bounds START
 * requests in flight, never running Runs: a Runner that is slow to answer (a laptop falling asleep)
 * holds at most this many of the Host-wide `maxConcurrentDispatches`, so starts to the Home and
 * every other computer keep going meanwhile.
 */
export const maxStartsInFlightPerEnvironment = 4;
const dispatchBackoffMaxMs = 30_000;
/**
 * How often a Run's start is tried when the Host itself fails before sending it. Nothing reached a
 * Runner, so trying again cannot run it twice. Only a failure this Run may be the cause of counts:
 * while the Host has no database connection its Runs wait, however long that takes.
 */
const maxStartAttempts = 5;
export class ExecutionCoordinator {
  readonly #dispatcher: DurableCommandDispatcher;
  readonly #dispatcherId: string;
  readonly #maxConcurrentDispatches: number;
  readonly #maxConcurrentControls: number;
  readonly #maxConcurrentTriggerPrograms: number;
  readonly #maxQueuedBytes: number;
  readonly #maxQueuedCommands: number;
  readonly #clock: Clock;
  readonly #now: () => number;
  readonly #onPending: ExecutionCoordinatorOptions["onPending"];
  readonly #onDispatchError: ExecutionCoordinatorOptions["onDispatchError"];
  readonly #pollIntervalMs: number;
  readonly #store: ExecutionCoordinatorStore;
  readonly #dispatchBackoff = new Map<CommandId, DispatchBackoff>();
  #backoffRecords = 0;
  readonly #dispatchingIds = new Set<CommandId>();
  readonly #queuedIds = new Set<CommandId>();
  #pollGeneration = 0;
  readonly #claimedThroughPoll = new Map<CommandId, number>();
  readonly #activeThreads = new Set<ThreadId>();
  readonly #activeTriggerIds = new Set<TriggerId>();
  readonly #blockedTriggerIds = new Set<TriggerId>();
  #wakeGeneration = 0;
  readonly #dispatchingRunIds = new Set<RunId>();
  /** Run starts in flight per environment; see `maxStartsInFlightPerEnvironment`. */
  readonly #startsInFlight = new Map<EnvironmentId, number>();
  readonly #queue: QueueEntry[] = [];
  #queuedBytes = 0;
  #activeRuns = 0;
  #activeControls = 0;
  #activeTriggerPrograms = 0;
  #controller: AbortController | undefined;
  #cancelPoll: (() => void) | undefined;
  #pollAt = 0;
  #readFailed = false;
  readonly #owedSettlements = new Map<CommandId, () => Promise<unknown>>();
  #claimFailed = false;
  readonly #reads = new CoalescedWake({
    run: () => this.#poll(),
    onSettled: () => this.#schedulePoll(),
    onError: () => {
      this.#readFailed = true;
    },
  });
  #stopping: Promise<void> | undefined;
  constructor(options: ExecutionCoordinatorOptions) {
    this.#dispatcher = options.dispatcher;
    this.#dispatcherId = options.dispatcherId;
    this.#maxConcurrentDispatches = positiveInteger(
      options.maxConcurrentDispatches,
      "maxConcurrentDispatches",
    );
    this.#maxConcurrentControls = positiveInteger(
      options.maxConcurrentControls ?? options.maxConcurrentDispatches,
      "maxConcurrentControls",
    );
    this.#maxConcurrentTriggerPrograms = positiveInteger(
      options.maxConcurrentTriggerPrograms,
      "maxConcurrentTriggerPrograms",
    );
    this.#maxQueuedBytes = positiveInteger(options.maxQueuedBytes, "maxQueuedBytes");
    this.#maxQueuedCommands = positiveInteger(options.maxQueuedCommands, "maxQueuedCommands");
    this.#clock = options.clock ?? systemClock;
    this.#now = this.#clock.now;
    this.#onPending = options.onPending;
    this.#onDispatchError = options.onDispatchError;
    this.#pollIntervalMs = positiveInteger(options.pollIntervalMs ?? 500, "pollIntervalMs");
    this.#store = options.store;
  }
  start(): void {
    if (this.#controller)
      throw new OpensteerError({
        code: "conflict",
        message: "Coordinator already started",
      });
    this.#controller = new AbortController();
    this.wake();
  }
  /**
   * A computer registered: what needed it from another one is tried now, not at its backoff.
   * An engine that failed keeps its wait, or a computer that comes and goes would start it
   * each time.
   */
  computerBack(runnerId: RunnerId): void {
    for (const backoff of this.#dispatchBackoff.values())
      if (backoff.waitsFor === runnerId) backoff.nextEligibleAt = 0;
    this.wake();
  }

  wake(): void {
    if (!this.#controller || this.#controller.signal.aborted) return;
    this.#wakeGeneration += 1;
    this.#blockedTriggerIds.clear();
    this.#cancelPoll?.();
    this.#cancelPoll = undefined;
    this.#reads.wake();
  }
  async stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    this.#stopping = this.#stop();
    return this.#stopping;
  }
  async #stop(): Promise<void> {
    this.#controller?.abort(new CoordinatorStoppedError());
    this.#cancelPoll?.();
    this.#cancelPoll = undefined;
    await this.#reads.stop();
    while (this.#activeRuns > 0 || this.#activeControls > 0 || this.#activeTriggerPrograms > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    this.#queue.length = 0;
    this.#queuedIds.clear();
    this.#claimedThroughPoll.clear();
    this.#activeTriggerIds.clear();
    this.#blockedTriggerIds.clear();
    this.#dispatchBackoff.clear();
    // Startup recovery returns dispatched resendable controls to pending.
    this.#owedSettlements.clear();
    this.#queuedBytes = 0;
    this.#controller = undefined;
    this.#stopping = undefined;
  }
  async #poll(): Promise<void> {
    this.#claimFailed = false;
    for (const [commandId, write] of this.#owedSettlements) {
      try {
        await write();
        this.#owedSettlements.delete(commandId);
      } catch {
        this.#claimFailed = true;
      }
    }
    const recordedBefore = this.#backoffRecords;
    const listingGeneration = ++this.#pollGeneration;
    const commands = await this.#store.listPendingCommands(this.#maxQueuedCommands);
    for (const [id, claimedPoll] of this.#claimedThroughPoll) {
      if (claimedPoll < listingGeneration) this.#claimedThroughPoll.delete(id);
    }
    const signal = this.#controller?.signal;
    if (signal && !signal.aborted) this.#onPending?.(commands, signal);
    this.#readFailed = false;
    // Backoff is dispatch pacing for commands that are still pending. A command
    // that has left the listing can never be dispatched again, so its entry is
    // dropped and the map stays bounded by the queue it paces. A command being
    // dispatched is missing from a listing read meanwhile, and so is one
    // rejected since the read began, which its retry lists again.
    const pending = new Set(commands.map(({ id }) => id));
    for (const [id, backoff] of this.#dispatchBackoff) {
      if (!pending.has(id) && !this.#dispatchingIds.has(id) && backoff.recorded <= recordedBefore) {
        this.#dispatchBackoff.delete(id);
      }
    }
    for (const command of commands) {
      // A listing that began before claimCommand committed can still carry the
      // pre-claim pending row; skip it so the coordinator does not re-claim it.
      const claimedPoll = this.#claimedThroughPoll.get(command.id);
      if (claimedPoll !== undefined && claimedPoll >= listingGeneration) continue;
      if (this.#queuedIds.has(command.id)) {
        // A queued command keeps its place, with the row as this listing read it.
        const queued = this.#queue.find((entry) => entry.command.id === command.id);
        if (queued) queued.command = command;
        continue;
      }
      const bytes = Buffer.byteLength(JSON.stringify(command.payload), "utf8");
      // What a person waits for is listed first and taken even into a full queue.
      if (
        !command.runPersonWaited &&
        (this.#queue.length >= this.#maxQueuedCommands ||
          this.#queuedBytes + bytes > this.#maxQueuedBytes)
      ) {
        break;
      }
      this.#queue.push({
        bytes,
        command,
      });
      this.#queuedIds.add(command.id);
      this.#queuedBytes += bytes;
    }
    this.#pump();
  }
  #pump(): void {
    const signal = this.#controller?.signal;
    if (!signal || signal.aborted) return;
    const now = this.#now();
    // A Run's dispatch slot is held until its Runner accepts it; a Trigger
    // program's until its result. They draw from separate pools, so a Trigger
    // program that is waiting on a manual Occurrence never keeps a Run queued.
    while (
      this.#activeRuns < this.#maxConcurrentDispatches ||
      this.#activeControls < this.#maxConcurrentControls ||
      this.#activeTriggerPrograms < this.#maxConcurrentTriggerPrograms
    ) {
      const mayStart = ({ command }: QueueEntry): boolean => {
        if (command.threadId === null) return false;
        if (!this.#poolHasRoom(command)) return false;
        // A retry lists its command again before its own dispatch settles.
        if (this.#dispatchingIds.has(command.id)) return false;
        if (command.type === "run.execute" && this.#activeThreads.has(command.threadId)) {
          return false;
        }
        if (
          command.type === "run.execute" &&
          command.environmentId &&
          (this.#startsInFlight.get(command.environmentId) ?? 0) >= maxStartsInFlightPerEnvironment
        ) {
          return false;
        }
        const triggerId = commandTriggerId(command);
        if (
          triggerId !== null &&
          (this.#activeTriggerIds.has(triggerId) || this.#blockedTriggerIds.has(triggerId))
        ) {
          return false;
        }
        if ((this.#dispatchBackoff.get(command.id)?.nextEligibleAt ?? 0) > now) return false;
        return this.#dispatcher.isAvailable(command);
      };
      // A person's own start never stands behind those of the automations that woke before it.
      const persons = this.#queue.findIndex(
        (entry) => entry.command.runPersonWaited === true && mayStart(entry),
      );
      const index = persons < 0 ? this.#queue.findIndex(mayStart) : persons;
      if (index < 0) return;
      const [entry] = this.#queue.splice(index, 1);
      if (!entry || !entry.command.threadId) return;
      this.#queuedIds.delete(entry.command.id);
      this.#queuedBytes -= entry.bytes;
      const isTriggerProgram = entry.command.type === "trigger.execute";
      const isRun = entry.command.type === "run.execute";
      if (isTriggerProgram) this.#activeTriggerPrograms += 1;
      else if (isRun) this.#activeRuns += 1;
      else this.#activeControls += 1;
      const startingEnvironmentId = isRun ? entry.command.environmentId : null;
      if (startingEnvironmentId) {
        this.#startsInFlight.set(
          startingEnvironmentId,
          (this.#startsInFlight.get(startingEnvironmentId) ?? 0) + 1,
        );
      }
      const dispatchingRunId = isRun ? entry.command.runId : null;
      if (dispatchingRunId) this.#dispatchingRunIds.add(dispatchingRunId);
      const locksThread = isRun;
      if (locksThread) this.#activeThreads.add(entry.command.threadId);
      const triggerId = commandTriggerId(entry.command);
      if (triggerId !== null) this.#activeTriggerIds.add(triggerId);
      this.#dispatchingIds.add(entry.command.id);
      const startedAtWake = this.#wakeGeneration;
      let outcome: ExecuteOutcome = { kind: "done" };
      void personFirst(entry.command.runPersonWaited === true, () =>
        this.#execute(entry.command, signal),
      )
        .then(
          (result) => {
            outcome = result;
          },
          () => {
            // A Store failure after claim is still contained here: detached
            // coordinator work must never become an unhandled rejection.
            outcome = { kind: "claim-failed" };
          },
        )
        .finally(() => {
          if (isTriggerProgram) this.#activeTriggerPrograms -= 1;
          else if (isRun) this.#activeRuns -= 1;
          else this.#activeControls -= 1;
          if (startingEnvironmentId) {
            const starting = (this.#startsInFlight.get(startingEnvironmentId) ?? 1) - 1;
            if (starting > 0) this.#startsInFlight.set(startingEnvironmentId, starting);
            else this.#startsInFlight.delete(startingEnvironmentId);
          }
          if (dispatchingRunId) this.#dispatchingRunIds.delete(dispatchingRunId);
          if (locksThread && entry.command.threadId)
            this.#activeThreads.delete(entry.command.threadId);
          if (triggerId !== null) this.#activeTriggerIds.delete(triggerId);
          this.#dispatchingIds.delete(entry.command.id);
          if (outcome.kind === "blocked") {
            const blockedId = outcome.triggerId ?? triggerId;
            if (this.#wakeGeneration === startedAtWake) {
              if (blockedId !== null) {
                this.#blockedTriggerIds.add(blockedId);
                this.#evictQueuedTrigger(blockedId);
              }
              this.#pump();
            } else {
              // A wake arrived while the claim was in flight: the firing ahead may have just ended.
              this.wake();
            }
          } else if (outcome.kind === "done") {
            this.wake();
            this.#pump();
          } else {
            this.#pump();
            this.#claimFailed = true;
            this.#schedulePoll();
          }
        })
        .catch(() => undefined);
    }
  }

  #evictQueuedCommand(commandId: CommandId): void {
    if (!this.#queuedIds.delete(commandId)) return;
    const index = this.#queue.findIndex((entry) => entry.command.id === commandId);
    if (index < 0) return;
    const [removed] = this.#queue.splice(index, 1);
    if (removed) this.#queuedBytes -= removed.bytes;
  }

  #evictQueuedTrigger(triggerId: TriggerId): void {
    for (let index = this.#queue.length - 1; index >= 0; index -= 1) {
      const queued = this.#queue[index];
      if (!queued || commandTriggerId(queued.command) !== triggerId) continue;
      this.#queue.splice(index, 1);
      this.#queuedIds.delete(queued.command.id);
      this.#queuedBytes -= queued.bytes;
    }
  }

  /**
   * The Runs whose execute command this Host is dispatching right now. A
   * Runner that attaches meanwhile cannot hold them yet, and they are not lost:
   * their own dispatch settles them.
   */
  dispatchingRunIds(): readonly RunId[] {
    return [...this.#dispatchingRunIds];
  }
  #poolHasRoom(command: CommandRow): boolean {
    if (command.type === "trigger.execute") {
      return this.#activeTriggerPrograms < this.#maxConcurrentTriggerPrograms;
    }
    if (command.type === "run.execute") return this.#activeRuns < this.#maxConcurrentDispatches;
    return this.#activeControls < this.#maxConcurrentControls;
  }
  async #execute(command: PendingCommandRow, signal: AbortSignal): Promise<ExecuteOutcome> {
    let claimed: Awaited<ReturnType<ExecutionCoordinatorStore["claimCommand"]>>;
    try {
      claimed = await this.#store.claimCommand(command.id, this.#dispatcherId, {
        includeBlocked: true,
      });
    } catch {
      // The atomic claim rolled back. Leave the durable pending command for a
      // bounded poll retry rather than failing the Run or rejecting detached.
      return { kind: "claim-failed" };
    }
    if (!claimed) return { kind: "claim-failed" };
    if (claimed.blocked) {
      return { kind: "blocked", triggerId: claimed.triggerId };
    }
    this.#claimedThroughPoll.set(command.id, this.#pollGeneration);
    this.#evictQueuedCommand(command.id);

    if (claimed.terminalFailure) {
      const failure = claimed.terminalFailure;
      const input = claimed.terminalFailureInput ?? "authority-cohort";
      await this.#settle(command.id, () => this.#store.failCommand(command.id, failure, input));
      return { kind: "done" };
    }
    try {
      await this.#dispatcher.dispatch(claimed.command, signal);
      this.#dispatchBackoff.delete(command.id);
    } catch (error) {
      const unexpected = command.type === "run.execute" && isUnexpected(error);
      const waitsForDatabase =
        (unexpected || isResendableControlCommand(command.type)) && isDatabaseUnavailable(error);
      const counted = unexpected && !waitsForDatabase;
      const failedBefore = this.#dispatchBackoff.get(command.id)?.unexpected ?? 0;
      const dispatchError =
        unexpected || waitsForDatabase
          ? new CommandDispatchError(
              hostFailedMessage,
              counted && failedBefore + 1 >= maxStartAttempts ? "failed" : "retry",
              { cause: error, provenNotStarted: unexpected },
            )
          : normalizeDispatchError(error);
      if (dispatchError.disposition === "held") {
        // Waiting is not an error: nothing is logged, and no timer is set. It is listed again
        // only once what it waits for is back, and that wakes the coordinator.
        this.#dispatchBackoff.delete(command.id);
        await this.#settle(command.id, async () => {
          if (dispatchError.provenNotStarted) {
            await this.#store.retryCommand(command.id, dispatchError, { provenNotStarted: true });
          } else {
            await this.#store.retryCommand(command.id, dispatchError);
          }
          this.#claimedThroughPoll.delete(command.id);
        });
        return { kind: "done" };
      }
      this.#onDispatchError?.(error, claimed.command);
      // A Run outlives the connection that lost its control command, and so
      // must the command: one a Runner records once by ID is sent again.
      const resendable =
        dispatchError.disposition === "uncertain" && isResendableControlCommand(command.type);
      if (dispatchError.disposition === "retry" || resendable) {
        await this.#settle(command.id, async () => {
          if (dispatchError.provenNotStarted) {
            await this.#store.retryCommand(command.id, dispatchError, {
              provenNotStarted: true,
              ...(unexpected ? { failure: hostFailedMessage } : {}),
            });
          } else {
            await this.#store.retryCommand(command.id, dispatchError);
          }
          this.#claimedThroughPoll.delete(command.id);
          // Recorded once the retry has committed: a listing read before then
          // misses the command, and must not take it for one that left.
          this.#backOff(command, counted, dispatchError.waitsFor);
        });
      } else if (dispatchError.disposition === "failed") {
        const { failureCode, provenNotStarted } = dispatchError;
        await this.#settle(command.id, () =>
          provenNotStarted || failureCode
            ? this.#store.failCommand(command.id, dispatchError.message, undefined, failureCode, {
                provenNotStarted,
              })
            : this.#store.failCommand(command.id, dispatchError.message),
        );
      } else if (command.type === "run.steer") {
        await this.#settle(command.id, () =>
          this.#store.markSteerUnknown(command.id, dispatchError.message),
        );
      }
    }
    return { kind: "done" };
  }

  /**
   * The write that settles a claimed command. A claimed command is no longer
   * pending, so no listing will find it again: if this write fails it is owed,
   * kept here and retried on the poll interval until it commits.
   */
  async #settle(commandId: CommandId, write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
      this.#owedSettlements.delete(commandId);
    } catch (error) {
      this.#owedSettlements.set(commandId, write);
      throw error;
    }
  }

  /**
   * A retryable rejection means the destination is not ready, not that the
   * command is wrong. Pacing each command's own retries keeps one unreachable
   * Runner from spinning the whole queue at poll speed. One whose own computer
   * went away meanwhile is not timed: it is offered again once that is back.
   */
  #backOff(command: PendingCommandRow, unexpected: boolean, waitsFor?: RunnerId): void {
    const entry: DispatchBackoff = this.#dispatchBackoff.get(command.id) ?? {
      attempts: 0,
      unexpected: 0,
      nextEligibleAt: 0,
      recorded: 0,
    };
    entry.waitsFor = waitsFor;
    if (this.#dispatcher.isAvailable(command)) {
      entry.nextEligibleAt =
        this.#now() + Math.min(dispatchBackoffBaseMs * 2 ** entry.attempts, dispatchBackoffMaxMs);
      entry.attempts += 1;
    } else entry.nextEligibleAt = 0;
    if (unexpected) entry.unexpected += 1;
    entry.recorded = ++this.#backoffRecords;
    this.#dispatchBackoff.set(command.id, entry);
  }
  /**
   * Idle means no timer. A failed read or claim retries after the poll
   * interval; a command in backoff wakes the queue when it next becomes
   * eligible. Everything else is woken by the commit or Runner that changed it.
   */
  #schedulePoll(): void {
    const signal = this.#controller?.signal;
    if (!signal || signal.aborted) return;
    const now = this.#now();
    let at = this.#readFailed || this.#claimFailed ? now + this.#pollIntervalMs : Infinity;
    for (const { nextEligibleAt } of this.#dispatchBackoff.values())
      if (nextEligibleAt > now) at = Math.min(at, nextEligibleAt);
    if (at === Infinity || (this.#cancelPoll && this.#pollAt <= at)) return;
    this.#cancelPoll?.();
    this.#pollAt = at;
    this.#cancelPoll = this.#clock.schedule(() => {
      this.#cancelPoll = undefined;
      this.wake();
    }, at - now);
  }
}
class CoordinatorStoppedError extends Error {
  override readonly name = "CoordinatorStoppedError";

  constructor() {
    super("Coordinator stopped");
  }
}

type ExecuteOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "claim-failed" }
  | { readonly kind: "blocked"; readonly triggerId: TriggerId };

function commandTriggerId(command: Pick<CommandRow, "authoritySource" | "type">): TriggerId | null {
  if (command.type !== "trigger.execute") return null;
  const source = command.authoritySource;
  if (
    source &&
    typeof source === "object" &&
    "kind" in source &&
    source.kind === "trigger" &&
    "triggerId" in source &&
    typeof source.triggerId === "string"
  ) {
    return source.triggerId as TriggerId;
  }
  return null;
}

const startFailedMessage = "The AI engine could not be started.";
/** The Host's own failure before anything reached a Runner: no engine was asked to start. */
const hostFailedMessage = "Opensteer had a problem before it could start this. Send it again.";

function isAborted(error: unknown): boolean {
  return (
    error instanceof CoordinatorStoppedError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

/**
 * An error no rule of the Host raised, before anything was sent. A Runner's answer, or its silence
 * once a command was sent, is always a CommandDispatchError; one that is proven unsent may only
 * carry the Host's own error from its last checks.
 */
function isUnexpected(error: unknown): boolean {
  if (error instanceof CommandDispatchError)
    return error.provenNotStarted && error.cause instanceof Error && isUnexpected(error.cause);
  return !(isAborted(error) || (error instanceof OpensteerError && error.code !== "internal"));
}

function normalizeDispatchError(error: unknown): CommandDispatchError {
  if (error instanceof CommandDispatchError) return error;
  if (isAborted(error)) {
    return new CommandDispatchError("Dispatch was aborted before sending.", "retry", {
      cause: error,
      provenNotStarted: true,
    });
  }
  if (error instanceof OpensteerError && error.code !== "internal") {
    return new CommandDispatchError(error.message, error.retryable ? "retry" : "failed", {
      cause: error,
    });
  }
  return new CommandDispatchError(startFailedMessage, "failed", {
    cause: error,
  });
}
function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1)
    throw new TypeError(`${name} must be a positive integer`);
  return value;
}
