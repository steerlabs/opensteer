import { OpensteerError, createId, type CommandId } from "@opensteer/core";
import type { CommandRow, PendingCommandRow } from "@opensteer/database";
import { aPersonWaits } from "@opensteer/database/person-first";
import { createDatabase } from "@opensteer/database/connection";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  CommandDispatchError,
  ExecutionCoordinator,
  maxStartsInFlightPerEnvironment,
  type ExecutionCoordinatorStore,
} from "./execution-coordinator.js";
describe("ExecutionCoordinator", () => {
  it("fails a Run at once for a reason the Host knows, in that reason's words", async () => {
    const message = "The native conversation is missing";
    const error = new OpensteerError({ code: "conflict", message });
    const command = pendingCommand();
    const store = fakeStore(command);
    const onDispatchError = vi.fn();
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch: async () => {
          throw error;
        },
      },
      dispatcherId: "test",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      onDispatchError,
      store: store.value,
    });
    coordinator.start();
    await waitFor(() => store.failCommand.mock.calls.length === 1);
    await coordinator.stop();
    expect(onDispatchError).toHaveBeenCalledWith(error, {
      ...command,
      status: "dispatched",
    });
    expect(store.failCommand).toHaveBeenCalledWith(command.id, message);
  });
  it.each(["authority-cohort", "seed-input"] as const)(
    "terminalizes lost authority with %s scope without dispatching",
    async (scope) => {
      const command = pendingCommand();
      const dispatch = vi.fn(async () => undefined);
      const failCommand = vi.fn(async () => undefined);
      const coordinator = new ExecutionCoordinator({
        dispatcher: {
          dispatch,
          isAvailable: () => true,
        },
        dispatcherId: "test-dispatcher",
        maxConcurrentDispatches: 1,
        maxConcurrentTriggerPrograms: 1,
        maxQueuedBytes: 10_000,
        maxQueuedCommands: 10,
        pollIntervalMs: 10_000,
        store: {
          claimCommand: vi.fn(async () => ({
            command: {
              ...command,
              status: "dispatched" as const,
            },
            events: [],
            terminalFailure: "Execution authority is no longer active.",
            ...(scope === "seed-input"
              ? {
                  terminalFailureInput: scope,
                }
              : {}),
          })),
          failCommand,
          listPendingCommands: vi.fn().mockResolvedValueOnce([command]).mockResolvedValue([]),
          markSteerUnknown: vi.fn(async () => undefined),
          retryCommand: vi.fn(async () => undefined),
        },
      });
      coordinator.start();
      await waitFor(() => failCommand.mock.calls.length === 1);
      await coordinator.stop();
      expect(dispatch).not.toHaveBeenCalled();
      expect(failCommand).toHaveBeenCalledWith(
        command.id,
        "Execution authority is no longer active.",
        scope,
      );
    },
  );
  it("reads again at once for a command queued while a read was running", async () => {
    const command = pendingCommand();
    let finishFirstRead: (commands: PendingCommandRow[]) => void = () => undefined;
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirstRead = resolve;
          }),
      )
      .mockResolvedValueOnce([command])
      .mockResolvedValue([]);
    const dispatch = vi.fn(async () => undefined);
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        dispatch,
        isAvailable: () => true,
      },
      dispatcherId: "test",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      // The fallback poll must not be what finds it.
      pollIntervalMs: 3_600_000,
      store: {
        ...fakeStore(command).value,
        claimCommand: vi.fn(async () => ({
          command: {
            ...command,
            status: "dispatched" as const,
          },
          events: [],
        })),
        listPendingCommands,
      },
    });
    coordinator.start();
    await waitFor(() => listPendingCommands.mock.calls.length === 1);
    coordinator.wake();
    finishFirstRead([]);
    await waitFor(() => dispatch.mock.calls.length === 1);
    await coordinator.stop();
  });
  it("reports fresh durable demand and cancels observations without claiming offline commands", async () => {
    const command = pendingCommand();
    const store = fakeStore(command).value;
    const onPending = vi.fn();
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockResolvedValueOnce([command])
      .mockResolvedValue([]);
    const claimCommand = vi.fn<ExecutionCoordinatorStore["claimCommand"]>();
    const coordinator = new ExecutionCoordinator({
      dispatcher: { dispatch: vi.fn(), isAvailable: () => false },
      dispatcherId: "test",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      store: { ...store, listPendingCommands, claimCommand },
      onPending,
    });
    coordinator.start();
    try {
      await waitFor(() => onPending.mock.calls.length === 1);
      const signal = onPending.mock.calls[0]![1] as AbortSignal;
      expect(onPending).toHaveBeenCalledWith([command], signal);
      expect(signal.aborted).toBe(false);
      coordinator.wake();
      await waitFor(() => onPending.mock.calls.length === 2);
      expect(onPending).toHaveBeenLastCalledWith([], signal);
      expect(claimCommand).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
    expect(onPending.mock.calls[0]![1].aborted).toBe(true);
  });
  it("starts again after stopping, and stops again", async () => {
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockResolvedValue([]);
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        dispatch: vi.fn(async () => undefined),
        isAvailable: () => true,
      },
      dispatcherId: "test",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 1,
      store: {
        ...fakeStore(pendingCommand()).value,
        listPendingCommands,
      },
    });
    coordinator.start();
    await waitFor(() => listPendingCommands.mock.calls.length === 1);
    await coordinator.stop();
    const stoppedAt = listPendingCommands.mock.calls.length;
    coordinator.start();
    await waitFor(() => listPendingCommands.mock.calls.length === stoppedAt + 1);
    await coordinator.stop();

    // Only a stop that really ran lets it start a third time.
    coordinator.start();
    await coordinator.stop();
  });
  it("contains a transient claim failure and retries it on the bounded poll", async () => {
    const command = pendingCommand();
    const dispatched = {
      command: {
        ...command,
        status: "dispatched" as const,
      },
      events: [],
    };
    const claimCommand = vi
      .fn<ExecutionCoordinatorStore["claimCommand"]>()
      .mockRejectedValueOnce(new Error("transient database lock failure"))
      .mockResolvedValueOnce(dispatched);
    const failCommand = vi.fn(async () => undefined);
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockResolvedValueOnce([command])
      .mockResolvedValueOnce([command])
      .mockResolvedValue([]);
    const retryCommand = vi.fn(async () => undefined);
    const dispatch = vi.fn(async () => undefined);
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        dispatch,
        isAvailable: () => true,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 5,
      store: {
        claimCommand,
        failCommand,
        listPendingCommands,
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand,
      },
    });
    coordinator.start();
    await waitFor(() => dispatch.mock.calls.length === 1);
    await coordinator.stop();
    expect(claimCommand).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledWith(dispatched.command, expect.any(AbortSignal));
    expect(failCommand).not.toHaveBeenCalled();
    expect(retryCommand).not.toHaveBeenCalled();
  });
  it("starts what a person waits for before the automations that woke first", async () => {
    const automations = Array.from({ length: 5 }, () => pendingCommand({ runPersonWaited: false }));
    const persons = pendingCommand({ runPersonWaited: true });
    const all = [...automations, persons];
    const release = Promise.withResolvers<void>();
    const waited: boolean[] = [];
    const dispatch = vi.fn(async () => {
      waited.push(aPersonWaits());
      if (dispatch.mock.calls.length === 1) await release.promise;
    });
    const listPendingCommands = vi
      .fn()
      .mockResolvedValueOnce(automations)
      .mockResolvedValueOnce([persons, ...automations.slice(1)])
      .mockResolvedValue([]);
    const coordinator = new ExecutionCoordinator({
      dispatcher: { dispatch, isAvailable: () => true },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 10_000,
      store: {
        claimCommand: vi.fn(async (id: CommandRow["id"]) => ({
          command: { ...all.find((command) => command.id === id)!, status: "dispatched" as const },
          events: [],
        })),
        failCommand: vi.fn(async () => undefined),
        listPendingCommands,
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand: vi.fn(async () => undefined),
      },
    });
    coordinator.start();
    await waitFor(() => dispatch.mock.calls.length === 1);
    coordinator.wake();
    await waitFor(() => listPendingCommands.mock.calls.length === 2);
    await listPendingCommands.mock.results[1]!.value;
    release.resolve();
    await waitFor(() => dispatch.mock.calls.length === 6);
    await coordinator.stop();
    const started = (dispatch.mock.calls as unknown as [CommandRow][]).map(
      ([command]) => command.id,
    );
    expect(started).toEqual([
      automations[0]!.id,
      persons.id,
      ...automations.slice(1).map(({ id }) => id),
    ]);
    expect(waited).toEqual([false, true, false, false, false, false]);
  });
  it("dispatches Runs from one Thread serially while using concurrency across Threads", async () => {
    const threadId = createId("thread");
    const first = pendingCommand({
      threadId,
    });
    const second = pendingCommand({
      threadId,
    });
    let releaseFirst!: () => void;
    const firstFinished = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const dispatch = vi.fn(async (command: CommandRow) => {
      if (command.id === first.id) await firstFinished;
    });
    const claimCommand = vi.fn(async (commandId: CommandRow["id"]) => {
      const command = commandId === first.id ? first : second;
      return {
        command: {
          ...command,
          status: "dispatched" as const,
        },
        events: [],
      };
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        dispatch,
        isAvailable: () => true,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 2,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 10_000,
      store: {
        claimCommand,
        failCommand: vi.fn(async () => undefined),
        listPendingCommands: vi.fn().mockResolvedValueOnce([first, second]).mockResolvedValue([]),
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand: vi.fn(async () => undefined),
      },
    });
    coordinator.start();
    await waitFor(() => dispatch.mock.calls.length === 1);
    expect(dispatch.mock.calls[0]?.[0].id).toBe(first.id);
    releaseFirst();
    await waitFor(() => dispatch.mock.calls.length === 2);
    await coordinator.stop();
    expect(dispatch.mock.calls.map(([command]) => command.id)).toEqual([first.id, second.id]);
  });
  it("starts a Run on one computer while another computer's Runner is slow to accept its starts", async () => {
    const laptop = createId("environment");
    const home = createId("environment");
    // Queued first: more Runs for a laptop that is falling asleep than the whole pool holds.
    const stalled = Array.from({ length: maxStartsInFlightPerEnvironment + 2 }, () =>
      pendingCommand({ environmentId: laptop }),
    );
    const homeRun = pendingCommand({ environmentId: home });
    const pending = [...stalled, homeRun];
    let wakeLaptop!: () => void;
    const laptopAnswers = new Promise<void>((resolve) => {
      wakeLaptop = resolve;
    });
    const dispatch = vi.fn(async (command: CommandRow) => {
      if (command.environmentId === laptop) await laptopAnswers;
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        dispatch,
        isAvailable: () => true,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: maxStartsInFlightPerEnvironment + 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 100_000,
      maxQueuedCommands: 100,
      pollIntervalMs: 10_000,
      store: {
        claimCommand: vi.fn(async (commandId: CommandRow["id"]) => {
          const command = pending.find((candidate) => candidate.id === commandId)!;
          return { command: { ...command, status: "dispatched" as const }, events: [] };
        }),
        failCommand: vi.fn(async () => undefined),
        listPendingCommands: vi.fn().mockResolvedValueOnce(pending).mockResolvedValue([]),
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand: vi.fn(async () => undefined),
      },
    });
    coordinator.start();
    // The Home's start goes out while the laptop still holds its starts; the laptop holds only
    // its own share of the pool, and nothing bounds how many Runs either computer runs.
    await waitFor(() => dispatch.mock.calls.some(([command]) => command.id === homeRun.id));
    expect(
      dispatch.mock.calls.filter(([command]) => command.environmentId === laptop),
    ).toHaveLength(maxStartsInFlightPerEnvironment);
    wakeLaptop();
    await waitFor(() => dispatch.mock.calls.length === pending.length);
    await coordinator.stop();
  });
  it("dispatches a Trigger program while every Run dispatch slot is taken", async () => {
    const run = pendingCommand();
    const triggerProgram = pendingCommand({
      type: "trigger.execute",
    });
    let releaseRun!: () => void;
    const runFinished = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const dispatch = vi.fn(async (command: CommandRow) => {
      if (command.id === run.id) await runFinished;
    });
    const claimCommand = vi.fn(async (commandId: CommandRow["id"]) => {
      const command = commandId === run.id ? run : triggerProgram;
      return {
        command: {
          ...command,
          status: "dispatched" as const,
        },
        events: [],
      };
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        dispatch,
        isAvailable: () => true,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 10_000,
      store: {
        claimCommand,
        failCommand: vi.fn(async () => undefined),
        listPendingCommands: vi
          .fn()
          .mockResolvedValueOnce([run, triggerProgram])
          .mockResolvedValue([]),
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand: vi.fn(async () => undefined),
      },
    });
    coordinator.start();
    // The Run holds the only Run slot for its whole execution; the Trigger
    // program is dispatched from its own pool without waiting for it.
    await waitFor(() => dispatch.mock.calls.length === 2);
    expect(dispatch.mock.calls.map(([command]) => command.id)).toEqual([run.id, triggerProgram.id]);
    releaseRun();
    await coordinator.stop();
  });
  it("dispatches a steer alongside the turn it is meant to join", async () => {
    const threadId = createId("thread");
    const turn = pendingCommand({
      threadId,
    });
    const steer = pendingCommand({
      idempotencyKey: "test-steer",
      payload: {
        type: "run.steer",
      },
      threadId,
      type: "run.steer",
    });
    let releaseTurn!: () => void;
    const turnFinished = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const dispatch = vi.fn(async (command: CommandRow) => {
      if (command.id === turn.id) await turnFinished;
    });
    const claimCommand = vi.fn(async (commandId: CommandRow["id"]) => {
      const command = commandId === turn.id ? turn : steer;
      return {
        command: {
          ...command,
          status: "dispatched" as const,
        },
        events: [],
      };
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        dispatch,
        isAvailable: () => true,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 2,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 10_000,
      store: {
        claimCommand,
        failCommand: vi.fn(async () => undefined),
        listPendingCommands: vi.fn().mockResolvedValueOnce([turn, steer]).mockResolvedValue([]),
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand: vi.fn(async () => undefined),
      },
    });
    coordinator.start();
    await waitFor(() => dispatch.mock.calls.length === 2);
    expect(dispatch.mock.calls.map(([command]) => command.id)).toEqual([turn.id, steer.id]);
    releaseTurn();
    await coordinator.stop();
  });
  it("paces a command's retryable rejections instead of redispatching at poll speed", async () => {
    const command = pendingCommand();
    const time = manualClock();
    const store = backoffStore(() => [command]);
    const dispatch = vi.fn(async () => {
      throw new CommandDispatchError("Runner is offline", "retry");
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      clock: time.clock,
      pollIntervalMs: 1,
      store: store.value,
    });
    coordinator.start();
    await waitFor(() => dispatch.mock.calls.length === 1);
    await wakeRepeatedly(coordinator, () => store.listPendingCommands.mock.calls.length);
    expect(dispatch).toHaveBeenCalledTimes(1);
    // Backoff arms one timer for when the command is eligible; it never polls.
    await waitFor(() => time.timers().length > 0);
    expect(time.timers()).toEqual([1_000]);
    time.advance(1_000);
    await waitFor(() => dispatch.mock.calls.length === 2);
    await coordinator.stop();
    expect(store.retryCommand).toHaveBeenCalledTimes(2);
  });

  describe("when the Host itself fails before sending a command", () => {
    const refused = new Error("the database system is shutting down");
    /** Dispatches `command`, letting each backoff pass, until its next attempt is a success. */
    const run = async (
      command: PendingCommandRow,
      failures: readonly Error[],
      computerLeaves = false,
    ) => {
      const time = manualClock();
      let there = true;
      let pending = [command];
      const store = backoffStore(() => pending);
      const remaining = [...failures];
      const dispatch = vi.fn(async () => {
        const failure = remaining.shift();
        there = !failure || !computerLeaves;
        if (failure) throw failure;
        pending = [];
      });
      const failCommand = vi.fn(async () => {
        pending = [];
      });
      const coordinator = new ExecutionCoordinator({
        clock: time.clock,
        dispatcher: { dispatch, isAvailable: () => there },
        dispatcherId: "test-dispatcher",
        maxConcurrentDispatches: 1,
        maxConcurrentTriggerPrograms: 1,
        maxQueuedBytes: 10_000,
        maxQueuedCommands: 10,
        pollIntervalMs: 1,
        store: { ...store.value, failCommand } as unknown as ExecutionCoordinatorStore,
      });
      coordinator.start();
      const refusals = () => store.retryCommand.mock.calls.length;
      for (let seen = 0; pending.length > 0; seen += 1) {
        await waitFor(() => pending.length === 0 || refusals() > seen);
        there = true;
        if (computerLeaves) coordinator.wake();
        else if (pending.length > 0) {
          await waitFor(() => time.timers().length > 0);
          time.advance(Math.min(...time.timers()));
        }
      }
      await coordinator.stop();
      return { dispatch, failCommand, retryCommand: store.retryCommand };
    };

    it("sends a Run once the failure has passed", async () => {
      const command = pendingCommand();
      const { dispatch, failCommand, retryCommand } = await run(command, [refused, refused]);
      expect(dispatch).toHaveBeenCalledTimes(3);
      expect(failCommand).not.toHaveBeenCalled();
      expect(retryCommand).toHaveBeenCalledWith(
        command.id,
        expect.objectContaining({ cause: refused }),
        // A call cannot wait for another try: the store ends it with this instead.
        {
          failure: "Opensteer had a problem before it could start this. Send it again.",
          provenNotStarted: true,
        },
      );
    });

    it.for([
      { how: "each wait passes", failure: refused },
      { how: "its computer leaves and returns each time", failure: refused, computerLeaves: true },
      {
        how: "it fails in the last check before the send",
        // What the Runner registry makes of an error thrown by that check.
        failure: new CommandDispatchError(refused.message, "retry", {
          cause: refused,
          provenNotStarted: true,
        }),
      },
    ])(
      "fails a Run after 5 tries, without exposing why, when $how",
      async ({ failure, computerLeaves }) => {
        const command = pendingCommand();
        const { dispatch, failCommand } = await run(
          command,
          Array(9).fill(failure),
          computerLeaves,
        );
        expect(dispatch).toHaveBeenCalledTimes(5);
        expect(failCommand.mock.calls).toEqual([
          [
            command.id,
            "Opensteer had a problem before it could start this. Send it again.",
            undefined,
            undefined,
            { provenNotStarted: true },
          ],
        ]);
      },
    );

    it("does not count waiting for a Runner against a Run's attempts", async () => {
      const offline = Array.from(
        { length: 6 },
        () => new CommandDispatchError("Runner is offline", "retry", { provenNotStarted: true }),
      );
      const { failCommand } = await run(pendingCommand(), [...offline, refused]);
      expect(failCommand).not.toHaveBeenCalled();
    });

    describe("because it has no database connection", () => {
      /** What a checkout really throws while PostgreSQL shuts down. */
      const unavailable = async () => {
        const pool = Object.assign(new EventEmitter(), {
          connect: () =>
            Promise.reject(
              Object.assign(new Error("the database system is shutting down"), { code: "57P03" }),
            ),
          options: {},
        }) as unknown as Parameters<typeof createDatabase>[1];
        const database = createDatabase({ connectionString: "" }, pool);
        return database
          .selectFrom("runs")
          .select("id")
          .execute()
          .then(
            () => expect.unreachable(),
            (error: Error) => error,
          );
      };

      it("keeps a Run waiting for as long as that lasts, then sends it", async () => {
        const failure = await unavailable();
        const lastCheck = new CommandDispatchError(failure.message, "retry", {
          cause: failure,
          provenNotStarted: true,
        });
        const command = pendingCommand();
        const { dispatch, failCommand, retryCommand } = await run(command, [
          ...Array(20).fill(failure),
          lastCheck,
          // Its own failures still count from none.
          ...Array(4).fill(refused),
        ]);
        expect(dispatch).toHaveBeenCalledTimes(26);
        expect(failCommand).not.toHaveBeenCalled();
        expect(retryCommand).toHaveBeenNthCalledWith(1, command.id, expect.anything(), {
          failure: "Opensteer had a problem before it could start this. Send it again.",
          provenNotStarted: true,
        });
      });

      it("sends an answer or a stop again, and still ends a steer, which its task requeues", async () => {
        const failure = await unavailable();
        for (const type of ["request.respond", "run.interrupt", "node.stop"] as const) {
          const { dispatch, failCommand } = await run(pendingCommand({ payload: { type }, type }), [
            failure,
          ]);
          expect(dispatch).toHaveBeenCalledTimes(2);
          expect(failCommand).not.toHaveBeenCalled();
        }
        const steer = pendingCommand({ payload: { type: "run.steer" }, type: "run.steer" });
        const { dispatch } = await run(steer, [failure]);
        expect(dispatch).toHaveBeenCalledTimes(1);
      });
    });

    it("leaves every other command to fail at once", async () => {
      const command = pendingCommand({ payload: { type: "run.steer" }, type: "run.steer" });
      const { dispatch, failCommand } = await run(command, [refused]);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(failCommand).toHaveBeenCalledTimes(1);
    });
  });

  describe("a start that was refused", () => {
    const failed = () => new CommandDispatchError("The AI engine stopped at once", "retry");
    /** A coordinator over `commands`, each start failing with `failure()` until it says nothing. */
    const start = (
      commands: readonly PendingCommandRow[],
      failure: () => Error | undefined,
      isAvailable: () => boolean = () => true,
    ) => {
      const time = manualClock();
      let pending = commands;
      const store = backoffStore(() => pending);
      const tried: string[] = [];
      const coordinator = new ExecutionCoordinator({
        clock: time.clock,
        dispatcher: {
          isAvailable,
          dispatch: async ({ id }) => {
            tried.push(id);
            const error = failure();
            if (error) throw error;
            pending = pending.filter((candidate) => candidate.id !== id);
          },
        },
        dispatcherId: "test-dispatcher",
        maxConcurrentDispatches: 4,
        maxConcurrentTriggerPrograms: 1,
        maxQueuedBytes: 10_000,
        maxQueuedCommands: 10,
        store: store.value,
      });
      coordinator.start();
      return {
        coordinator,
        time,
        tried,
        left: () => pending.length,
        refused: () => store.retryCommand.mock.calls.length,
        settled: () =>
          wakeRepeatedly(coordinator, () => store.listPendingCommands.mock.calls.length),
      };
    };

    it("goes at once when its own computer, which left meanwhile, is back", async () => {
      let there = true;
      let leaves = true;
      const environmentId = createId("environment");
      const commands = Array.from({ length: 3 }, () => pendingCommand({ environmentId }));
      const { coordinator, left, refused, settled, time, tried } = start(
        commands,
        () => {
          if (!leaves) return undefined;
          there = false;
          // However the start came to notice: its engine was being inspected.
          return new CommandDispatchError("The AI engine could not be inspected", "retry");
        },
        () => there,
      );
      await waitFor(() => refused() === 3);
      await settled();
      expect(tried).toHaveLength(3);
      expect(time.timers()).toEqual([]);
      leaves = false;
      there = true;
      coordinator.wake();
      // The clock never moved.
      await waitFor(() => left() === 0);
      expect(tried).toHaveLength(6);
      await coordinator.stop();
    });

    it("keeps its wait when the engine failed, however often a computer comes and goes", async () => {
      let there = true;
      const homeComputer = createId("runner");
      const { coordinator, settled, time, tried } = start([pendingCommand()], failed, () => there);
      await waitFor(() => time.timers().length > 0);
      for (let round = 0; round < 5; round += 1) {
        there = false;
        await settled();
        there = true;
        coordinator.computerBack(homeComputer);
        await settled();
      }
      expect(tried).toHaveLength(1);
      expect(time.timers()).toEqual([1_000]);
      time.advance(1_000);
      await waitFor(() => time.timers().includes(2_000));
      expect(tried).toHaveLength(2);
      await coordinator.stop();
    });

    it("goes at once when the other computer it needed is back, and only that one", async () => {
      const homeComputer = createId("runner");
      let unreadable = true;
      const { coordinator, left, refused, settled, time, tried } = start(
        [pendingCommand(), pendingCommand()],
        () =>
          unreadable
            ? new CommandDispatchError("Agent home's AGENTS.md could not be read", "retry", {
                waitsFor: homeComputer,
              })
            : undefined,
      );
      await waitFor(() => refused() === 2 && time.timers().length > 0);
      unreadable = false;
      coordinator.computerBack(createId("runner"));
      await settled();
      expect(tried).toHaveLength(2);
      coordinator.computerBack(homeComputer);
      await waitFor(() => left() === 0);
      expect(tried).toHaveLength(4);
      await coordinator.stop();
    });
  });

  /*
   * A stop or a Request answer can be on the wire when the connection drops,
   * so its delivery is uncertain:
   * - leaving it dispatched loses it while the Run reattaches and goes on;
   * - a steer must never be sent twice, so only it becomes unknown.
   */
  it("sends an interrupt or Request answer again after an uncertain delivery", async () => {
    for (const type of ["run.interrupt", "request.respond"] as const) {
      const command = pendingCommand({
        payload: {
          type,
        },
        type,
      });
      const store = backoffStore(() => [command]);
      const dispatch = vi.fn(async () => {
        throw new CommandDispatchError("Runner connection was lost", "uncertain");
      });
      const coordinator = new ExecutionCoordinator({
        dispatcher: {
          isAvailable: () => true,
          dispatch,
        },
        dispatcherId: "test-dispatcher",
        maxConcurrentDispatches: 1,
        maxConcurrentTriggerPrograms: 1,
        maxQueuedBytes: 10_000,
        maxQueuedCommands: 10,
        pollIntervalMs: 1,
        store: store.value,
      });
      coordinator.start();
      await waitFor(() => store.retryCommand.mock.calls.length === 1);
      await coordinator.stop();
      expect(store.retryCommand).toHaveBeenCalledWith(command.id, expect.anything());
      expect(store.markSteerUnknown).not.toHaveBeenCalled();
    }
  });
  it("keeps pacing a command that polls cannot see while it is being dispatched", async () => {
    const command = pendingCommand();
    const time = manualClock();
    // A claimed command leaves the pending listing until its retry commits.
    // Other admissions may wake a read during that time.
    let listed = true;
    let releaseRetry = () => {};
    const claimCommand = vi.fn(async () => {
      listed = false;
      return {
        command: {
          ...command,
          status: "dispatched" as const,
        },
        events: [],
      };
    });
    const retryCommand = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      listed = true;
      return [];
    });
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockImplementation(async () => (listed ? [command] : []));
    const dispatch = vi.fn(async () => {
      throw new CommandDispatchError("Runner is offline", "retry");
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      clock: time.clock,
      pollIntervalMs: 1,
      store: {
        claimCommand,
        failCommand: vi.fn(async () => undefined),
        listPendingCommands,
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand,
      } as unknown as ExecutionCoordinatorStore,
    });
    const settleWhileUnlisted = async () => {
      await waitFor(() => retryCommand.mock.calls.length === dispatch.mock.calls.length);
      const reads = listPendingCommands.mock.calls.length;
      coordinator.wake();
      await waitFor(() => listPendingCommands.mock.calls.length > reads);
      releaseRetry();
      await wakeRepeatedly(coordinator, () => listPendingCommands.mock.calls.length);
    };
    coordinator.start();
    await waitFor(() => dispatch.mock.calls.length === 1);
    await settleWhileUnlisted();
    expect(dispatch).toHaveBeenCalledTimes(1);
    await waitFor(() => time.timers().length > 0);
    time.advance(1_000);
    await waitFor(() => dispatch.mock.calls.length === 2);
    await settleWhileUnlisted();
    await waitFor(() => time.timers().length > 0);
    time.advance(1_000);
    await wakeRepeatedly(coordinator, () => listPendingCommands.mock.calls.length);
    // The second rejection doubled the wait instead of starting over.
    expect(dispatch).toHaveBeenCalledTimes(2);
    await waitFor(() => time.timers().length > 0);
    time.advance(1_000);
    await waitFor(() => dispatch.mock.calls.length === 3);
    await settleWhileUnlisted();
    await coordinator.stop();
  });
  it("keeps the backoff a command records while a listing that missed it is read", async () => {
    const first = pendingCommand();
    const second = pendingCommand();
    const time = manualClock();
    let secondAvailable = false;
    let releaseFirst = () => {};
    let finishListing = (_commands: readonly PendingCommandRow[]) => {};
    let listings = 0;
    // The second listing's snapshot was taken while both commands were claimed.
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockImplementation(async () => {
        listings += 1;
        if (listings === 1) return [first, second];
        if (listings === 2) {
          return new Promise((resolve) => {
            finishListing = resolve;
          });
        }
        return [second];
      });
    const dispatch = vi.fn(async (command: CommandRow) => {
      if (command.id === first.id) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return;
      }
      throw new CommandDispatchError("Runner is offline", "retry");
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: (command) => command.id === first.id || secondAvailable,
        dispatch,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 2,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      clock: time.clock,
      pollIntervalMs: 1,
      store: {
        claimCommand: vi.fn(async (id: CommandId) => ({
          command: {
            ...(id === first.id ? first : second),
            status: "dispatched" as const,
          },
          events: [],
        })),
        failCommand: vi.fn(async () => undefined),
        listPendingCommands,
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand: vi.fn(async () => undefined),
      } as unknown as ExecutionCoordinatorStore,
    });
    coordinator.start();
    await waitFor(() => dispatch.mock.calls.length === 1);
    coordinator.wake();
    await waitFor(() => listings === 2);
    // The second command is dispatched and rejected entirely within that read.
    secondAvailable = true;
    releaseFirst();
    await waitFor(() => dispatch.mock.calls.length === 2);
    finishListing([]);
    await wakeRepeatedly(coordinator, () => listings);
    // The clock never moves, so only a lost backoff could dispatch it again.
    expect(dispatch).toHaveBeenCalledTimes(2);
    await coordinator.stop();
  });
  it("keeps the backoff of a retry that commits while a listing that missed it is read", async () => {
    const command = pendingCommand();
    const time = manualClock();
    let releaseRetry = () => {};
    let finishListing = (_commands: readonly PendingCommandRow[]) => {};
    let listings = 0;
    // The second listing's snapshot was taken before the retry committed.
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockImplementation(async () => {
        listings += 1;
        if (listings !== 2) return [command];
        return new Promise((resolve) => {
          finishListing = resolve;
        });
      });
    const retryCommand = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      return [];
    });
    const dispatch = vi.fn(async () => {
      throw new CommandDispatchError("Runner is offline", "retry");
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      clock: time.clock,
      pollIntervalMs: 1,
      store: {
        claimCommand: vi.fn(async () => ({
          command: {
            ...command,
            status: "dispatched" as const,
          },
          events: [],
        })),
        failCommand: vi.fn(async () => undefined),
        listPendingCommands,
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand,
      } as unknown as ExecutionCoordinatorStore,
    });
    coordinator.start();
    await waitFor(() => retryCommand.mock.calls.length === 1);
    coordinator.wake();
    await waitFor(() => listings === 2);
    releaseRetry();
    await waitFor(() => !coordinator.dispatchingRunIds().includes(command.runId!));
    finishListing([]);
    await wakeRepeatedly(coordinator, () => listings);
    // The clock never moves, so only a lost backoff could dispatch it again.
    expect(dispatch).toHaveBeenCalledTimes(1);
    await coordinator.stop();
  });
  it("never claims a control command again while its own dispatch is settling", async () => {
    const command = pendingCommand({
      payload: {
        type: "run.interrupt",
      },
      type: "run.interrupt",
    });
    const time = manualClock();
    let listed = true;
    let resumeRetry = () => {};
    const claimCommand = vi.fn(async () => {
      listed = false;
      return {
        command: {
          ...command,
          status: "dispatched" as const,
        },
        events: [],
      };
    });
    // The retry has committed, so listings see the command again, before the
    // dispatch that rejected it has resumed.
    const retryCommand = vi.fn(async () => {
      listed = true;
      await new Promise<void>((resolve) => {
        resumeRetry = resolve;
      });
      return [];
    });
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockImplementation(async () => (listed ? [command] : []));
    const dispatch = vi.fn(async () => {
      throw new CommandDispatchError("Runner is offline", "retry");
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentControls: 2,
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      clock: time.clock,
      pollIntervalMs: 1,
      store: {
        claimCommand,
        failCommand: vi.fn(async () => undefined),
        listPendingCommands,
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand,
      } as unknown as ExecutionCoordinatorStore,
    });
    coordinator.start();
    await waitFor(() => retryCommand.mock.calls.length === 1);
    const reads = listPendingCommands.mock.calls.length;
    coordinator.wake();
    await waitFor(() => listPendingCommands.mock.calls.length > reads);
    expect(claimCommand).toHaveBeenCalledTimes(1);
    resumeRetry();
    await wakeRepeatedly(coordinator, () => listPendingCommands.mock.calls.length);
    // The clock never moves: the recorded backoff still holds it.
    expect(dispatch).toHaveBeenCalledTimes(1);
    await coordinator.stop();
  });
  it("retries a failed write after a claim instead of stranding the dispatched command", async () => {
    const command = pendingCommand({ payload: { type: "run.interrupt" }, type: "run.interrupt" });
    const time = manualClock();
    let listed = true;
    const store = backoffStore(() => (listed ? [command] : []));
    store.value.claimCommand = vi.fn(async () => {
      listed = false;
      return { command: { ...command, status: "dispatched" as const }, events: [] };
    }) as never;
    store.retryCommand
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValue(undefined);
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch: vi.fn(async () => {
          throw new CommandDispatchError("Runner connection was lost", "uncertain");
        }),
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      clock: time.clock,
      pollIntervalMs: 500,
      store: store.value,
    });
    coordinator.start();
    await waitFor(() => store.retryCommand.mock.calls.length === 1);
    // The command left the pending listing; only the owed write can settle it.
    await waitFor(() => time.timers().length > 0);
    time.advance(500);
    await waitFor(() => store.retryCommand.mock.calls.length === 2);
    await coordinator.stop();
  });
  it("drops the backoff of a command that has left the pending listing", async () => {
    const command = pendingCommand();
    const time = manualClock();
    let pending: readonly PendingCommandRow[] = [command];
    const store = backoffStore(() => pending);
    const dispatch = vi.fn(async () => {
      throw new CommandDispatchError("Runner is offline", "retry");
    });
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch,
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      clock: time.clock,
      pollIntervalMs: 1,
      store: store.value,
    });
    coordinator.start();
    await waitFor(() => dispatch.mock.calls.length === 1);
    pending = [];
    const reads = store.listPendingCommands.mock.calls.length;
    coordinator.wake();
    await waitFor(() => store.listPendingCommands.mock.calls.length > reads);
    pending = [command];
    coordinator.wake();

    // The clock never moves: only pruning can make this command eligible again.
    await waitFor(() => dispatch.mock.calls.length === 2);
    await coordinator.stop();
  });

  it("retries an unsent firing when coordinator.stop() aborts pre-send setup and preserves uncertain dispatches (Z8)", async () => {
    const command = pendingCommand({
      payload: { type: "trigger.execute" },
      runId: null,
      type: "trigger.execute",
    });
    const store = fakeStore(command);
    let dispatchEntered = false;
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch: async (_command, signal) => {
          dispatchEntered = true;
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          signal.throwIfAborted();
        },
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 10_000,
      store: store.value,
    });
    coordinator.start();
    await waitFor(() => dispatchEntered);
    await coordinator.stop();
    expect(store.retryCommand).toHaveBeenCalledWith(
      command.id,
      expect.objectContaining({ disposition: "retry", provenNotStarted: true }),
      { provenNotStarted: true },
    );
    expect(store.failCommand).not.toHaveBeenCalled();

    // If bytes may already have left (uncertain), coordinator shutdown must NEVER retry it.
    const sentCommand = pendingCommand({
      payload: { type: "trigger.execute" },
      runId: null,
      type: "trigger.execute",
    });
    const sentStore = fakeStore(sentCommand);
    let sentEntered = false;
    const sentCoordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch: async (_command, signal) => {
          sentEntered = true;
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new CommandDispatchError("Lost connection after frame left", "uncertain");
        },
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 10_000,
      store: sentStore.value,
    });
    sentCoordinator.start();
    await waitFor(() => sentEntered);
    await sentCoordinator.stop();
    expect(sentStore.retryCommand).not.toHaveBeenCalled();
    expect(sentStore.failCommand).not.toHaveBeenCalled();
  });

  it("attempts at most one claim per automation and schedules no poll while a firing is ahead (AB1)", async () => {
    const triggerId = createId("trigger");
    const waiting = Array.from({ length: 5 }, (_, index) =>
      pendingCommand({
        authoritySource: { kind: "trigger", triggerId },
        createdAt: new Date(1_700_000_000_000 + index * 1_000),
        payload: { occurrenceId: createId("triggerOccurrence"), type: "trigger.execute" },
        runId: null,
        type: "trigger.execute",
      }),
    );
    let firingAhead = true;
    const dispatched: CommandId[] = [];
    const listPendingCommands = vi.fn<ExecutionCoordinatorStore["listPendingCommands"]>(async () =>
      waiting.filter((cmd) => !dispatched.includes(cmd.id)),
    );
    const claimCommand = vi.fn(
      async (
        id: CommandId,
        _dispatcherId: string,
        options?: { readonly includeBlocked?: boolean },
      ) => {
        const found = waiting.find((cmd) => cmd.id === id);
        if (!found) return null;
        if (firingAhead) {
          return options?.includeBlocked ? { blocked: "firing-ahead" as const, triggerId } : null;
        }
        return {
          command: { ...found, status: "dispatched" as const },
        };
      },
    );
    const clock = manualClock();
    const coordinator = new ExecutionCoordinator({
      clock: clock.clock,
      dispatcher: {
        isAvailable: () => true,
        dispatch: async (command) => {
          dispatched.push(command.id);
          firingAhead = true;
        },
      },
      dispatcherId: "ab1-test",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 4,
      maxQueuedBytes: 100_000,
      maxQueuedCommands: 100,
      pollIntervalMs: 500,
      store: {
        claimCommand: claimCommand as unknown as ExecutionCoordinatorStore["claimCommand"],
        failCommand: vi.fn(async () => undefined),
        listPendingCommands,
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand: vi.fn(async () => undefined),
      },
    });
    coordinator.start();
    await waitFor(() => claimCommand.mock.calls.length >= 1);
    // Let any microtasks settle.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // At most one claim attempt for all 5 waiting firings of the same automation, and NO poll timer!
    expect(claimCommand).toHaveBeenCalledTimes(1);
    expect(clock.timers()).toEqual([]);
    const listsAfterBlocked = listPendingCommands.mock.calls.length;
    const claimsAfterBlocked = claimCommand.mock.calls.length;
    // Advance 2.5 seconds (5 poll intervals): zero statements!
    clock.advance(2_500);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(listPendingCommands).toHaveBeenCalledTimes(listsAfterBlocked);
    expect(claimCommand).toHaveBeenCalledTimes(claimsAfterBlocked);
    // When the firing ahead ends and wakes the coordinator, the earliest waiting firing runs at once.
    firingAhead = false;
    coordinator.wake();
    await waitFor(() => dispatched.length === 1);
    expect(dispatched).toEqual([waiting[0]!.id]);
    await coordinator.stop();
  });
  it("V1 (A1): a held firing the Runner refused after its frame left is retried as proven not started", async () => {
    const command = pendingCommand({
      payload: { type: "trigger.execute" },
      runId: null,
      type: "trigger.execute",
    });
    const store = fakeStore(command);
    const coordinator = new ExecutionCoordinator({
      dispatcher: {
        isAvailable: () => true,
        dispatch: async () => {
          throw new CommandDispatchError("Automation is held", "held", { provenNotStarted: true });
        },
      },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 1,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 10_000,
      store: store.value,
    });
    coordinator.start();
    await waitFor(() => store.retryCommand.mock.calls.length === 1);
    await coordinator.stop();
    expect(store.retryCommand).toHaveBeenCalledWith(
      command.id,
      expect.objectContaining({ disposition: "held", provenNotStarted: true }),
      { provenNotStarted: true },
    );
  });
  it("does not re-claim a command listed again while its claim was still in flight", async () => {
    const command = pendingCommand();
    const clock = manualClock();
    let pending = true;
    const claimGate = Promise.withResolvers<void>();
    const claimStarted = Promise.withResolvers<void>();
    const claimCommand = vi.fn(async () => {
      claimStarted.resolve();
      await claimGate.promise;
      if (!pending) return null;
      pending = false;
      return {
        command: {
          ...command,
          status: "dispatched" as const,
        },
        events: [],
      };
    });
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockImplementation(async () => (pending ? [command] : []));
    const dispatch = vi.fn(async () => undefined);
    const coordinator = new ExecutionCoordinator({
      clock: clock.clock,
      dispatcher: { dispatch, isAvailable: () => true },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 2,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 500,
      store: {
        claimCommand,
        failCommand: vi.fn(async () => undefined),
        listPendingCommands,
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand: vi.fn(async () => undefined),
      },
    });
    coordinator.start();
    await claimStarted.promise;
    // Another commit wakes the coordinator while claimCommand is waiting on the DB lock.
    coordinator.wake();
    await waitFor(() => listPendingCommands.mock.calls.length === 2);
    claimGate.resolve();
    await waitFor(() => dispatch.mock.calls.length === 1);
    await waitFor(() => listPendingCommands.mock.calls.length === 3);
    // Let any microtask pump settle; a stale duplicate must not trigger a second claimCommand.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(claimCommand).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(clock.timers()).toEqual([]);
    await coordinator.stop();
  });
  it("ignores a stale listing started before claim committed, while still retrying retried commands", async () => {
    const command = pendingCommand();
    const clock = manualClock();
    let pending = true;
    let firstDispatch = true;
    const staleListingStarted = Promise.withResolvers<void>();
    const releaseStaleListing = Promise.withResolvers<void>();
    const claimGate = Promise.withResolvers<void>();
    const claimStarted = Promise.withResolvers<void>();
    let listCalls = 0;
    const listPendingCommands = vi
      .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
      .mockImplementation(async () => {
        listCalls += 1;
        if (listCalls === 2) {
          staleListingStarted.resolve();
          await releaseStaleListing.promise;
          // Snapshot was captured before claimCommand committed.
          return [command];
        }
        return pending ? [command] : [];
      });
    const claimCommand = vi.fn(async () => {
      if (claimCommand.mock.calls.length === 1) {
        claimStarted.resolve();
        await claimGate.promise;
      }
      if (!pending) return null;
      pending = false;
      return {
        command: {
          ...command,
          status: "dispatched" as const,
        },
        events: [],
      };
    });
    const retryCommand = vi.fn(async () => {
      pending = true;
    });
    const dispatch = vi.fn(async () => {
      if (firstDispatch) {
        firstDispatch = false;
        return;
      }
    });
    const coordinator = new ExecutionCoordinator({
      clock: clock.clock,
      dispatcher: { dispatch, isAvailable: () => true },
      dispatcherId: "test-dispatcher",
      maxConcurrentDispatches: 2,
      maxConcurrentTriggerPrograms: 1,
      maxQueuedBytes: 10_000,
      maxQueuedCommands: 10,
      pollIntervalMs: 500,
      store: {
        claimCommand,
        failCommand: vi.fn(async () => undefined),
        listPendingCommands,
        markSteerUnknown: vi.fn(async () => undefined),
        retryCommand,
      },
    });
    coordinator.start();
    await claimStarted.promise;
    // Start a listing BEFORE claimCommand commits, and hold it until AFTER dispatch settles.
    coordinator.wake();
    await staleListingStarted.promise;
    claimGate.resolve();
    await waitFor(() => dispatch.mock.calls.length === 1);
    // Allow .finally() to remove from #dispatchingIds and schedule another wake.
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseStaleListing.resolve();
    await waitFor(() => listPendingCommands.mock.calls.length >= 3);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(claimCommand).toHaveBeenCalledTimes(1);
    expect(clock.timers()).toEqual([]);
    // If the command later returns to pending (e.g., retry / recovery), a fresh wake claims it.
    pending = true;
    coordinator.wake();
    await waitFor(() => dispatch.mock.calls.length === 2);
    expect(claimCommand).toHaveBeenCalledTimes(2);
    await coordinator.stop();
  });
});
function backoffStore(pending: () => readonly PendingCommandRow[]) {
  const claimCommand = vi.fn(async (id: CommandId) => {
    const command = pending().find((candidate) => candidate.id === id);
    if (!command) return null;
    return {
      command: {
        ...command,
        status: "dispatched" as const,
      },
      events: [],
    };
  });
  const failCommand = vi.fn(async () => undefined);
  const listPendingCommands = vi
    .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
    .mockImplementation(async () => pending());
  const retryCommand = vi.fn(async () => undefined);
  const markSteerUnknown = vi.fn(async () => undefined);
  return {
    listPendingCommands,
    markSteerUnknown,
    retryCommand,
    value: {
      claimCommand,
      failCommand,
      listPendingCommands,
      markSteerUnknown,
      retryCommand,
    } as unknown as ExecutionCoordinatorStore,
  };
}
function fakeStore(command: PendingCommandRow) {
  const claimCommand = vi.fn(async () => ({
    command: {
      ...command,
      status: "dispatched" as const,
    },
    events: [],
  }));
  const failCommand = vi.fn(async () => undefined);
  const listPendingCommands = vi
    .fn<ExecutionCoordinatorStore["listPendingCommands"]>()
    .mockResolvedValueOnce([command])
    .mockResolvedValue([]);
  const retryCommand = vi.fn(async () => undefined);
  const markSteerUnknown = vi.fn(async () => undefined);
  return {
    claimCommand,
    failCommand,
    listPendingCommands,
    retryCommand,
    value: {
      claimCommand,
      failCommand,
      listPendingCommands,
      markSteerUnknown,
      retryCommand,
    },
  };
}
function pendingCommand(overrides: Partial<PendingCommandRow> = {}): PendingCommandRow {
  const now = new Date();
  return {
    requestResponseKeyVersion: null,
    actorPrincipalId: "pri_00000000-0000-4000-8000-000000000099" as CommandRow["actorPrincipalId"],
    attempts: 0,
    authoritySource: {
      kind: "user-session",
    },
    createdAt: now,
    dispatcherId: null,
    environmentId: createId("environment"),
    encryptedRequestResponse: null,
    id: createId("command"),
    idempotencyKey: "test-turn",
    lastError: null,
    payload: {
      type: "run.execute",
    },
    requestedBy: createId("user"),
    runHarnessInstanceId: null,
    runPersonWaited: null,
    runId: createId("run"),
    status: "pending",
    threadId: createId("thread"),
    type: "run.execute",
    updatedAt: now,
    ...overrides,
  };
}

/** Time that moves only when the test says so, with the timers it armed. */
function manualClock(start = 1_700_000_000_000) {
  let now = start;
  const scheduled = new Set<{ readonly at: number; readonly run: () => void }>();
  return {
    clock: {
      now: () => now,
      schedule(run: () => void, milliseconds: number) {
        const timer = { at: now + milliseconds, run };
        scheduled.add(timer);
        return () => scheduled.delete(timer);
      },
    },
    advance(milliseconds: number) {
      now += milliseconds;
      for (const timer of [...scheduled].sort((left, right) => left.at - right.at)) {
        if (timer.at > now) continue;
        scheduled.delete(timer);
        timer.run();
      }
    },
    timers: () => [...scheduled].map((timer) => timer.at - now),
  };
}

/** Other commits wake the queue meanwhile; a held backoff must survive each read. */
async function wakeRepeatedly(
  coordinator: ExecutionCoordinator,
  reads: () => number,
  times = 5,
): Promise<void> {
  for (let wake = 0; wake < times; wake += 1) {
    const before = reads();
    coordinator.wake();
    await waitFor(() => reads() > before);
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Condition was not reached");
}
