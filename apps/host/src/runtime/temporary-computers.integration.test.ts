import { createId, HarnessIdSchema } from "@opensteer/core";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import {
  testModelSelection,
  testReadyHarnessCatalog,
} from "@opensteer/database/test-support/store";
import {
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  runEventsCapability,
} from "@opensteer/protocol";
import { runnerIdentityRevokedCloseCode } from "@opensteer/orchestration";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { TemporaryComputers } from "./temporary-computers.js";
import {
  closed,
  connectPrimary,
  startPrivateMachineHost,
  waitForCondition,
} from "./private-machine-host.test-support.js";

const graceMs = 1_500;

async function connectTemporaryComputer(home: Awaited<ReturnType<typeof startPrivateMachineHost>>) {
  const minted = await home.api["commands.dispatch"]({
    allowedModules: ["agents", "shell"],
    ephemeral: true,
    idempotencyKey: randomUUID(),
    name: "Cloud worker",
    // Added to run tasks: a new computer starts with "Let agents use" off unless its adding says.
    access: { use: true, browser: true, apps: true, files: false },
    type: "runner.enrollment.createLocal",
  });
  if (!minted.ok) throw new Error(minted.error.message);
  if (minted.data.type !== "runner.enrollment.createLocal") throw new Error("No enrollment");
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const worker = await connectPrimary(
    home.hostPort,
    RunnerDescriptorSchema.parse({
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      capabilities: [runEventsCapability],
      device: { form: "server", platform: "linux" },
      modules: { agents: { environmentIds: [environmentId], harnessDrivers: [] } },
      name: "Cloud worker",
      runnerId,
      runnerKind: "local",
      runtimeVersion: "integration",
    }),
    { token: minted.data.token },
  );
  const listed = async () => {
    const response = await home.api["machines.list"]({});
    if (!response.ok) throw new Error(response.error.message);
    return response.data.machines.find((machine) => machine.selfRunnerId === runnerId);
  };
  await waitForCondition(async () => (await listed())?.status === "online");
  return { runnerId, environmentId, worker, listed };
}

it("removes a temporary computer gone past its grace, failing its task's Run as removal does", async () => {
  const database = await cloneTestDatabase("host");
  let host: Awaited<ReturnType<typeof startPrivateMachineHost>> | undefined;
  try {
    host = await startPrivateMachineHost(database.url, {
      remoteAccess: true,
      temporaryComputerGraceMs: graceMs,
    });
    const home = host;
    const { runnerId, environmentId, worker, listed } = await connectTemporaryComputer(home);
    expect(await listed()).toMatchObject({ lifecycle: "temporary" });
    // The Home's own computer is never temporary.
    const response = await home.api["machines.list"]({});
    if (!response.ok) throw new Error(response.error.message);
    expect(
      response.data.machines.find((machine) => machine.selfRunnerId === home.hostingComputerId),
    ).not.toHaveProperty("lifecycle");

    worker.socket.close();
    await closed(worker.socket);
    await waitForCondition(async () => (await listed())?.status === "offline");
    // A task left on it while it is away.
    const harness = await home.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Worker engine",
      stateKind: "isolated",
    });
    await home.store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harness.id)],
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    const { thread } = await home.store.createThread({
      createdBy: home.ownerId,
      environmentId,
      harnessInstanceId: harness.id,
      modelSelection: testModelSelection,
      idempotencyKey: `temporary-task-${randomUUID()}`,
      title: "Work on the worker",
    });
    const queued = await home.store.enqueueThreadInput({
      requestedBy: home.ownerId,
      threadId: thread.id,
      content: [{ type: "text", text: "Work here" }],
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey: `temporary-input-${thread.id}`,
    });
    const runId = queued.run?.id;
    if (!runId) throw new Error("Expected a queued Run");

    // Gone past the grace: removed as the person would remove it.
    await waitForCondition(async () => (await listed()) === undefined);
    const run = await home.store.database
      .selectFrom("runs")
      .select(["status", "failure"])
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    expect(run.status).toBe("failed");
    expect(run.failure).toMatchObject({ code: "runner_revoked" });
    const runner = await home.store.database
      .selectFrom("runners")
      .select(["ephemeral", "revokedAt"])
      .where("id", "=", runnerId)
      .executeTakeFirstOrThrow();
    expect(runner.ephemeral).toBe(true);
    expect(runner.revokedAt).not.toBeNull();
    // No person removed it: the Home records the expiry as a device leaving does.
    expect(
      await home.store.database
        .selectFrom("securityAudit")
        .select(["action", "actorUserId", "targetType", "metadata"])
        .where("targetId", "=", runnerId)
        .execute(),
    ).toEqual([
      {
        action: "device.expired",
        actorUserId: null,
        targetType: "device",
        metadata: { by: "temporary-computer-expiry" },
      },
    ]);

    // Coming back with the old identity is refused as removed, so the Runner stops.
    const refused = connectPrimary(
      home.hostPort,
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [runEventsCapability],
        modules: { agents: { environmentIds: [environmentId], harnessDrivers: [] } },
        name: "Cloud worker",
        runnerId,
        runnerKind: "local",
        runtimeVersion: "integration",
      }),
      { privateKey: worker.privateKey },
    );
    await expect(refused).rejects.toThrow(`socket closed with ${runnerIdentityRevokedCloseCode}`);
  } finally {
    await host?.close();
    await database.drop();
  }
});

it("does not remove again a temporary computer the person removed while it was away", async () => {
  const database = await cloneTestDatabase("host");
  let host: Awaited<ReturnType<typeof startPrivateMachineHost>> | undefined;
  try {
    host = await startPrivateMachineHost(database.url, {
      remoteAccess: true,
      temporaryComputerGraceMs: graceMs,
    });
    const home = host;
    const disconnected = vi.spyOn(TemporaryComputers.prototype, "disconnected");
    const forget = vi.spyOn(TemporaryComputers.prototype, "forget");
    const { runnerId, worker, listed } = await connectTemporaryComputer(home);
    worker.socket.close();
    await closed(worker.socket);
    await waitForCondition(async () => (await listed())?.status === "offline");
    await vi.waitFor(() => expect(disconnected).toHaveBeenCalled());
    const computers = disconnected.mock.contexts.at(-1) as TemporaryComputers;
    expect(computers.pending(runnerId)).toBe(true);
    const machine = await listed();
    if (!machine) throw new Error("Expected the temporary computer");
    const revoked = await home.api["commands.dispatch"]({
      idempotencyKey: randomUUID(),
      machineId: machine.id,
      type: "machine.revoke",
    });
    if (!revoked.ok) throw new Error(revoked.error.message);
    expect(await listed()).toBeUndefined();
    // No connection was there to end as revoked; the revocation itself disarms its grace.
    await vi.waitFor(() => expect(forget).toHaveBeenCalledWith(runnerId));
    expect(computers.pending(runnerId)).toBe(false);
    const runner = await home.store.database
      .selectFrom("runners")
      .select("revokedAt")
      .where("id", "=", runnerId)
      .executeTakeFirstOrThrow();
    expect(runner.revokedAt).not.toBeNull();
  } finally {
    vi.restoreAllMocks();
    await host?.close();
    await database.drop();
  }
});
