import { ModelSelectionSchema } from "@opensteer/core";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import {
  HarnessInstanceCatalogSchema,
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  agentSessionGuardsCapability,
  runEventsCapability,
  runExecuteRequiredCapabilities,
  runnerUpdateStopCapability,
  type HostToRunnerMessage,
} from "@opensteer/protocol";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  connectPrimary,
  startPrivateMachineHost,
  waitForMessage,
} from "./private-machine-host.test-support.js";

/** A real Home with a made-up clock, and a stand-in Runner whose engine answers as it is told. */
async function play(
  engine: { status: "authentication-required" | "error" | "ready" },
  capabilities: readonly string[],
  scenario: (computer: {
    readonly home: Awaited<ReturnType<typeof startPrivateMachineHost>>;
    readonly runner: WebSocket;
    /** The minutes at which the engine was looked at, which count as use. */
    readonly looks: number[];
    readonly until: (minute: number) => Promise<void>;
  }) => Promise<void>,
) {
  const database = await cloneTestDatabase("host");
  const clock = new ManualClock();
  const start = clock.now();
  // One time for the whole Home: some of it reads the date itself.
  vi.setSystemTime(start);
  const looks: number[] = [];
  let host: Awaited<ReturnType<typeof startPrivateMachineHost>> | undefined;
  let socket: WebSocket | undefined;
  try {
    const home = await startPrivateMachineHost(database.url, { executionClock: clock });
    host = home;
    socket = new WebSocket(`ws://127.0.0.1:${home.hostPort}/internal/v1/runners`);
    const runner = socket;
    runner.on("message", (raw: WebSocket.RawData) => {
      const message = JSON.parse(raw.toString()) as HostToRunnerMessage;
      if (message.type !== "host.inspect-harnesses" && message.type !== "host.reconcile-harnesses")
        return;
      const inspected = message.harnesses.filter(
        ({ id }) =>
          message.type === "host.inspect-harnesses" ||
          message.inspect === undefined ||
          message.inspect.includes(id),
      );
      if (inspected.length > 0) looks.push((clock.now() - start) / 60_000);
      const { bootId, connectionGeneration, connectionId, connectionLeaseId, runnerId } = message;
      runner.send(
        JSON.stringify({
          bootId,
          connectionGeneration,
          connectionId,
          connectionLeaseId,
          runnerId,
          catalogs: inspected.map((harness) =>
            HarnessInstanceCatalogSchema.parse({
              driverKind: harness.driverKind,
              harnessInstanceId: harness.id,
              setupMethods: [],
              ...(engine.status === "ready"
                ? {
                    continuationIdentity: {
                      continuationKey: "runner:v1:8tErnQuB1d-nw979Rab9a4JN0RE_tKRvI_Rtmy45Bbo",
                      driverKind: harness.driverKind,
                    },
                    models: [
                      {
                        displayName: "GPT-5.6 Sol",
                        isDefault: true,
                        modelId: "gpt-5.6-sol",
                        options: [],
                        providerId: "openai",
                      },
                    ],
                  }
                : { detail: "It says no", models: [] }),
              status: engine.status,
            }),
          ),
          ...(message.type === "host.reconcile-harnesses" ? { reconciled: true } : {}),
          requestId: message.requestId,
          type: "runner.harness-catalog",
        }),
      );
    });
    const primary = await connectPrimary(
      home.hostPort,
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [
          agentSessionGuardsCapability,
          "filesystem",
          "network-egress",
          ...runExecuteRequiredCapabilities,
          runEventsCapability,
          ...capabilities,
        ],
        modules: {
          agents: {
            environmentIds: [home.ownerEnvironmentId],
            reconcileHarnessInspection: 1,
            harnessDrivers: [
              {
                accessModes: ["full-access"],
                driverKind: "codex",
                readiness: "configured",
                sources: [
                  {
                    fields: [],
                    kind: "first-party",
                    label: "OpenAI",
                    quota: "windows",
                    sourceId: "openai",
                    stateKinds: ["ambient", "isolated"],
                  },
                ],
              },
            ],
          },
        },
        name: "Computer",
        runnerId: home.hostingComputerId,
        runnerKind: "main",
        runtimeVersion: "integration",
      }),
      { privateKey: home.hostingPrivateKey },
      runner,
    );
    const read = () => home.store.listHarnessCatalogs([home.ownerEnvironmentId]);
    await expect
      .poll(async () => (await read()).map(({ catalog }) => catalog.status))
      .toEqual([engine.status]);
    const until = async (minute: number) => {
      while (clock.now() < start + minute * 60_000) {
        vi.setSystemTime(clock.now() + 60_000);
        clock.advanceBy(60_000);
        const renewed = waitForMessage(
          runner,
          (message) => message.type === "host.connection.lease-renewed",
        );
        runner.send(
          JSON.stringify({
            ...primary.fence,
            activeRunIds: [],
            activeTriggerOccurrenceIds: [],
            activeWatchActivationIds: [],
            sentAt: new Date(clock.now()).toISOString(),
            type: "runner.heartbeat",
          }),
        );
        await renewed;
        // A pass reads the database before it asks the engine.
        await read();
        await read();
        await read();
      }
    };
    await scenario({ home, runner, looks, until });
  } finally {
    socket?.terminate();
    await host?.close();
    await database.drop();
    vi.useRealTimers();
  }
}

const cloudComputer = [runnerUpdateStopCapability];

it.each([
  ["authentication-required", 0],
  // One passing failure must not stay on the screen, so it is looked at once more.
  ["error", 1],
] as const)(
  "lets a Cloud Computer sleep thirty minutes after its last use while its engine says %s",
  (status, again) =>
    play({ status }, cloudComputer, async ({ home, looks, until }) => {
      await until(45);
      const later = looks.filter((at) => at > 0);
      expect(later).toHaveLength(again);
      expect(Math.max(0, ...later)).toBeLessThan(5);
      // Somebody opens the models: that look is the last use from here.
      const opened = await home.api["harness.catalog.refresh"]({
        environmentId: home.ownerEnvironmentId,
        force: false,
      });
      expect(opened.ok).toBe(true);
      await until(120);
      expect(looks.filter((at) => at > 0)).toEqual([...later, 45]);
    }),
);

it("goes on looking by the clock at the engines of any other computer", () =>
  play({ status: "authentication-required" }, [], async ({ looks, until }) => {
    await until(45);
    expect(looks.filter((at) => at > 0).length).toBeGreaterThanOrEqual(4);
  }));

it("asks for the sign-in when somebody signed out during a long quiet, and goes on after it", () => {
  const engine: Parameters<typeof play>[0] = { status: "ready" };
  return play(engine, cloudComputer, async ({ home, looks, runner, until }) => {
    await until(40);
    expect(looks.filter((at) => at > 0)).toEqual([]);
    engine.status = "authentication-required";
    const { store } = home;
    const [harness] = await store.listHarnessInstances({
      environmentIds: [home.ownerEnvironmentId],
    });
    const { thread } = await store.createThread({
      createdBy: home.ownerId,
      environmentId: home.ownerEnvironmentId,
      harnessInstanceId: harness!.id,
      idempotencyKey: randomUUID(),
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-5.6-sol",
        options: {},
        providerId: "openai",
      }),
      title: "After a long quiet",
    });
    const sent: string[] = [];
    runner.on("message", (raw: WebSocket.RawData) => {
      const message = JSON.parse(raw.toString()) as HostToRunnerMessage;
      if (message.type === "host.command" && message.command.type === "run.execute")
        sent.push(message.command.context.threadId);
    });
    const message = await home.api["commands.dispatch"]({
      content: [{ text: "Please go on", type: "text" }],
      delivery: "queue",
      idempotencyKey: randomUUID(),
      threadId: thread.id,
      type: "thread.sendMessage",
    });
    expect(message.ok).toBe(true);
    const state = async () => ({
      runs: await store.database
        .selectFrom("runs")
        .select(["status", "failure"])
        .where("threadId", "=", thread.id)
        .execute(),
      asks: await store.database
        .selectFrom("requests")
        .select("status")
        .where("originatingThreadId", "=", thread.id)
        .execute(),
    });
    await vi.waitFor(
      async () =>
        expect(await state()).toEqual({
          runs: [{ status: "queued", failure: null }],
          asks: [{ status: "pending" }],
        }),
      { timeout: 10_000 },
    );
    expect(looks).toContain(40);
    await until(43);
    expect(sent).toEqual([]);
    // The task's queue is held for a while: nothing can start, so nothing is looked at either.
    await store.database
      .updateTable("threads")
      .set({ inputQueuePaused: true })
      .where("id", "=", thread.id)
      .execute();
    await until(75);
    expect(looks.filter((at) => at > 60)).toEqual([]);
    const resumed = await home.api["commands.dispatch"]({
      idempotencyKey: randomUUID(),
      threadId: thread.id,
      type: "thread.inputQueue.resume",
    });
    expect(resumed.ok).toBe(true);
    // Signed in outside Opensteer: nobody tells the Home, and the message still goes.
    engine.status = "ready";
    await until(87);
    await vi.waitFor(() => expect(sent).toEqual([thread.id]), { timeout: 10_000 });
    expect((await state()).runs).toMatchObject([{ failure: null }]);
  });
});
