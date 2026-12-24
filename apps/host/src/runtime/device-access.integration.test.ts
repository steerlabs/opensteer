import { createHostRuntime } from "./runtime.js";
import { RequestIdSchema } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { callMcpTool } from "../mcp/call-tool.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import {
  acceptCallerRun,
  connectCallerMachine,
  connectTargetMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  enrollmentToken,
  startMachineAccessWireHost,
  updateAccessPolicy,
  waitForExecute,
} from "./machine-access-protocol.test-support.js";

const filesAskFirst = { use: true, browser: true, apps: true, files: false };

it("holds device access through MCP and resumes with rebuilt routes after the policy commit", async () => {
  const database = await createMachineAccessDatabase(process.env.OPENSTEER_TEST_DATABASE_URL!);
  const closers: (() => Promise<unknown>)[] = [() => database.drop()];
  try {
    const host = await startMachineAccessWireHost(database.url, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Home",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => caller.close());
    const target = await connectTargetMachine(host, {
      name: "Workshop",
      token: await enrollmentToken(host, {
        allowedModules: ["shell"],
        idempotencyKey: "disabled-workshop",
        name: "Workshop",
        access: filesAskFirst,
      }),
    });
    closers.unshift(() => target.close());
    const run = await dispatchCallerRun(host, caller, {
      key: "request-files",
      title: "Read project",
    });
    expect(run.machineAccess.machines).toEqual([]);
    expect(run.integrationTools.instructions).not.toContain(target.runnerId);
    expect(await callMcpTool(host.origin, run.toolsToken, "computer_list", {})).toMatchObject({
      structuredContent: {
        computers: expect.arrayContaining([
          expect.objectContaining({
            computerId: target.runnerId,
            online: true,
            // Its Runner offers no agents module, so it does not run tasks.
            access: {
              browser: "unsupported",
              apps: "unsupported",
              files: "disabled",
              agents: "unsupported",
            },
            canRunTasks: false,
          }),
          expect.objectContaining({
            computerId: caller.runnerId,
            hosting: true,
            access: expect.objectContaining({ files: "enabled", agents: "enabled" }),
            canRunTasks: true,
          }),
        ]),
      },
    });
    const stopped = Promise.withResolvers<void>();
    const stop = host.store.stopHeldRun.bind(host.store);
    vi.spyOn(host.store, "stopHeldRun").mockImplementation(async (...args) => {
      const result = await stop(...args);
      if (args[1] === "device-access") stopped.resolve();
      return result;
    });
    const held = callMcpTool(host.origin, run.toolsToken, "access_request", {
      ask: { kind: "computer", computerId: target.runnerId, access: "files" },
      reason: "Read project",
    });
    void held.catch(() => undefined);
    const requestId = await vi.waitFor(
      async () => {
        const waiting = await host.store.requests.waitingOnUserPage({
          userId: host.ownerId,
          limit: 10,
        });
        const requests = waiting.requests
          .map((r) => r.request)
          .filter((r) => r.originatingRunId === run.runId);
        expect(requests).toHaveLength(1);
        return requests[0]!.id;
      },
      { timeout: 10000 },
    );
    // The person's app reads the task, then reviews the Requests it lists, as shipped apps do.
    const owner = { headers: host.ownerHeaders };
    const task = await testRpcData(
      host.origin,
      "thread.snapshot.get",
      { threadId: run.threadId },
      owner,
    );
    const review = task.pendingRequests.map(({ id, revision }) => ({ id, revision }));
    expect(review.map(({ id }) => id)).toEqual([requestId]);
    expect(
      (
        await testRpcData(
          host.origin,
          "thread.requests.list",
          { threadId: run.threadId, review },
          owner,
        )
      ).requests,
    ).toMatchObject([
      {
        id: requestId,
        kind: "person.question",
        status: "pending",
        command: {
          type: "access.set",
          agentReason: "Read project",
          alsoCovers: [],
          command: { change: { kind: "files", deviceId: target.runnerId, rule: "allow" } },
        },
      },
    ]);
    expect(
      await host.store.database
        .selectFrom("agentControlRequests")
        .select("action")
        .where("runId", "=", run.runId)
        .execute(),
    ).not.toContainEqual({ action: "device.access.request" });
    await updateAccessPolicy(host, {
      runnerId: target.runnerId,
      expectedRevision: 1,
      key: "enable-workshop",
      policy: { reach: "owner", commands: true, forwarding: true, shares: [] },
    });
    await withTimeout(stopped.promise, 5000, {
      timeoutError: () => new Error("Fulfilled access never stopped the Run with stale routes"),
    });
    const next = waitForExecute(caller.primary.socket);
    await run.reportInterrupted();
    const command = await next;
    expect(command.command.context.runId).not.toBe(run.runId);
    expect(command.command.context.machineAccess.machines).toEqual(
      expect.arrayContaining([expect.objectContaining({ runnerId: target.runnerId })]),
    );
    expect(command.command.context.agentTools.instructions).toBe(run.integrationTools.instructions);
    const continued = await acceptCallerRun(host, caller, command);
    await target.disconnect();
    await vi.waitFor(
      async () => {
        expect(
          await callMcpTool(host.origin, continued.toolsToken, "computer_list", {}),
        ).toMatchObject({
          structuredContent: {
            computers: expect.arrayContaining([
              expect.objectContaining({
                computerId: target.runnerId,
                online: false,
                access: {
                  browser: "unsupported",
                  apps: "unsupported",
                  files: "enabled",
                  agents: "unsupported",
                },
              }),
            ]),
          },
        });
      },
      { timeout: 5000 },
    );
    await continued.complete();
    await held.catch(() => undefined);
    expect((await host.store.requests.get(RequestIdSchema.parse(requestId)))?.status).toBe(
      "fulfilled",
    );
  } finally {
    await cleanup();
  }
  async function cleanup() {
    vi.restoreAllMocks();
    const errors: unknown[] = [];
    for (const close of closers) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Device access test cleanup failed");
  }
}, 60000);

it("keeps an Ask first command across a Home restart and answers it afterwards", async ({
  onTestFinished,
}) => {
  const database = await createMachineAccessDatabase(process.env.OPENSTEER_TEST_DATABASE_URL!);
  onTestFinished(() => database.drop());
  const host = await startMachineAccessWireHost(database.url, {
    manualRunner: true,
    remoteAccess: true,
  });
  onTestFinished(() => host.close());
  const caller = await connectCallerMachine(host, {
    name: "Home",
    token: host.hostingRunnerEnrollmentToken,
  });
  const target = await connectTargetMachine(host, {
    name: "Workshop",
    token: await enrollmentToken(host, {
      allowedModules: ["shell"],
      idempotencyKey: "add-workshop",
      name: "Workshop",
      access: filesAskFirst,
    }),
  });
  const run = await dispatchCallerRun(host, caller, { key: "restart", title: "Read project" });
  // A waiting call loses its transport. The durable command must remain answerable.
  const held = callMcpTool(host.origin, run.toolsToken, "access_request", {
    ask: { kind: "computer", computerId: target.runnerId, access: "files" },
    reason: "Read project",
  }).catch(() => undefined);
  const id = await vi.waitFor(
    async () => {
      const pending = await host.store.requests.waitingOnUserPage({
        userId: host.ownerId,
        limit: 10,
      });
      expect(pending.requests).toHaveLength(1);
      return pending.requests[0]!.request.id;
    },
    { timeout: 10000 },
  );
  await Promise.all([caller.close(), target.close()]);
  await host.runtime.close();
  await held;
  const restarted = await createHostRuntime(host.config);
  if (restarted.kind !== "personal") throw new Error("Expected a personal Home");
  onTestFinished(() => restarted.close());
  await restarted.listen();
  const owner = { headers: host.ownerHeaders };
  const task = await testRpcData(
    host.origin,
    "thread.snapshot.get",
    { threadId: run.threadId },
    owner,
  );
  const review = task.pendingRequests.map(({ id, revision }) => ({ id, revision }));
  expect(review).toEqual([{ id, revision: expect.anything() }]);
  const listed = await testRpcData(
    host.origin,
    "thread.requests.list",
    { threadId: run.threadId, review },
    owner,
  );
  expect(listed.requests).toMatchObject([
    {
      id,
      status: "pending",
      command: {
        type: "access.set",
        command: { change: { kind: "files", deviceId: target.runnerId, rule: "allow" } },
      },
    },
  ]);
  await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "request.command.approve",
      requestId: id,
      expectedRevision: review[0]!.revision,
      idempotencyKey: "allow-workshop",
    },
    owner,
  );
  expect((await restarted.store.requests.get(id))?.status).toBe("fulfilled");
}, 60000);

it("refuses every ask for a computer at No access, asks no one, and links to its setting", async ({
  onTestFinished,
}) => {
  const database = await createMachineAccessDatabase(process.env.OPENSTEER_TEST_DATABASE_URL!);
  onTestFinished(() => database.drop());
  const host = await startMachineAccessWireHost(database.url, {
    remoteAccess: true,
    manualRunner: true,
  });
  onTestFinished(() => host.close());
  const caller = await connectCallerMachine(host, {
    name: "Home",
    token: host.hostingRunnerEnrollmentToken,
  });
  onTestFinished(() => caller.close());
  const target = await connectTargetMachine(host, {
    name: "Workshop",
    token: await enrollmentToken(host, {
      allowedModules: ["shell"],
      idempotencyKey: "no-access-workshop",
      name: "Workshop",
      access: { ...filesAskFirst, use: false },
    }),
  });
  onTestFinished(() => target.close());
  const run = await dispatchCallerRun(host, caller, { key: "no-access", title: "Read project" });
  for (const access of ["apps", "files", "full_disk_access"]) {
    const answer = await callMcpTool(host.origin, run.toolsToken, "access_request", {
      ask: { kind: "computer", computerId: target.runnerId, access },
      reason: "Read project",
    });
    expect(answer, access).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          message: "Agents can't use Workshop. Do not request access.",
          next: expect.stringMatching(
            new RegExp(
              `they can change this at https?://\\S+/settings/devices/${target.runnerId}\\.$`,
            ),
          ),
        },
      },
    });
  }
  expect(await host.store.database.selectFrom("requests").select("id").execute()).toEqual([]);
});
