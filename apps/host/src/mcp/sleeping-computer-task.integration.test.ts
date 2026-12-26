import { createId, ThreadIdSchema } from "@opensteer/core";
import { personalComputerGrant } from "@opensteer/database";
import {
  describeStore,
  enrollTestRunner,
  testModelSelection,
  testReadyHarnessCatalog,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import { HarnessInstanceCatalogSchema, machineAccessPolicyDefault } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect } from "vitest";
import { connection, errorText, serveMcp } from "./connection-caller.test-support.js";

/**
 * A Home whose own computer is asleep, with a second sleeping computer outside the agent's grant.
 * `wakes` says whether the Home can wake them: a Cloud Computer, or a Mac with its lid closed.
 */
async function sleeping(fixture: StoreFixture, wakes: boolean, online = false) {
  const { store, database } = fixture;
  const f = await fixture.createRunFixture("sleeping-main");
  await database
    .updateTable("personalRemoteAccess")
    .set({ generation: 1, mode: "private", routeOrigin: "https://personal.example.test" })
    .execute();
  const hidden = createId("runner");
  const hiddenEnvironment = createId("environment");
  await enrollTestRunner(store, {
    allowedModules: personalComputerGrant,
    createdBy: f.userId,
    environmentId: hiddenEnvironment,
    name: "Hidden computer",
    runnerId: hidden,
    runnerKind: "local",
    tokenSuffix: hidden,
  });
  const hiddenComputer = await store.requireSelfDeviceId(hidden);
  await database
    .updateTable("devices")
    .set({ accessPolicy: sql`${JSON.stringify(machineAccessPolicyDefault)}::jsonb` })
    .where("id", "=", hiddenComputer)
    .execute();
  await store.recordHarnessCatalogs({
    catalogs: [testReadyHarnessCatalog(f.harnessInstance.id)],
    environmentId: f.environmentId,
    expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
  });
  const url = await serveMcp(fixture, { connected: () => online, wakes: () => wakes });
  const agent = await connection(store, url, {
    accessMode: "approval-required",
    userId: f.userId,
    grant: { scope: "selected", tasks: true, resources: [] },
  });
  const create = (extra: Record<string, unknown> = {}) =>
    agent.client.callTool({
      name: "opensteer_task_create",
      arguments: { title: "Work", message: "Start work", operationKey: "start", ...extra },
    });
  const tasks = () =>
    database.selectFrom("threads").selectAll().where("id", "!=", f.threadId).execute();
  /** What waits for the computer: the coordinator asks for its wake for exactly this. */
  const waiting = async (threadId: string) =>
    (await store.listPendingCommands()).filter((command) => command.threadId === threadId);
  return { f, agent, create, tasks, waiting, hiddenComputer };
}

describeStore("an agent's new task on a sleeping computer", (it) => {
  it("is queued on a computer its Home wakes, once per key, and the wait says where it stands", async ({
    storeFixture,
  }) => {
    const { f, agent, create, tasks, waiting } = await sleeping(storeFixture, true);
    const computerId = await storeFixture.store.requireSelfDeviceId(f.runnerId);
    const created = await create({ computerId });
    expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
    expect((await create({ computerId })).structuredContent).toEqual(created.structuredContent);
    const [task, ...more] = await tasks();
    expect(more).toEqual([]);
    expect(task).toMatchObject({
      originConnectionId: agent.id,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      modelSelection: testModelSelection,
      accessMode: "approval-required",
    });
    expect(await waiting(task!.id)).toMatchObject([
      { type: "run.execute", status: "pending", environmentId: f.environmentId },
    ]);
    const { taskId } = created.structuredContent as { taskId: string };
    const waited = await agent.client.callTool({
      name: "opensteer_task_wait",
      arguments: { taskId, timeoutMs: 1_000 },
    });
    expect(waited.isError, JSON.stringify(waited.content)).not.toBe(true);
    expect(waited.structuredContent).toMatchObject({
      status: "timed_out",
      next: expect.stringContaining("asked to wake and is not connected yet"),
    });
  });

  it("distinguishes a slow engine from a confirmed sign-in wait on a connected computer", async ({
    storeFixture,
  }) => {
    const { f, agent, create } = await sleeping(storeFixture, true, true);
    const taskId = ThreadIdSchema.parse(
      ((await create()).structuredContent as { taskId: string }).taskId,
    );
    const read = () =>
      agent.client.callTool({ name: "opensteer_task_read", arguments: { taskId } });
    const wait = () =>
      agent.client.callTool({ name: "opensteer_task_wait", arguments: { taskId, timeoutMs: 500 } });
    const status = (value: "queued" | "starting") =>
      storeFixture.database
        .updateTable("runs")
        .set({ status: value })
        .where("threadId", "=", taskId)
        .execute();
    expect((await read()).structuredContent).not.toHaveProperty("next");
    await status("starting");
    for (const response of [await read(), await wait()]) {
      expect(response.structuredContent).toMatchObject({
        next: expect.stringContaining("still starting"),
      });
      expect(JSON.stringify(response.structuredContent)).not.toContain("sign in");
    }
    await status("queued");
    await storeFixture.store.recordHarnessCatalogs({
      catalogs: [
        HarnessInstanceCatalogSchema.parse({
          driverKind: "native",
          harnessInstanceId: f.harnessInstance.id,
          status: "authentication-required",
          models: [],
          detail: "private provider detail",
        }),
      ],
      environmentId: f.environmentId,
      expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
    });
    for (const response of [await read(), await wait()]) {
      expect(response.structuredContent).toMatchObject({
        next: expect.stringContaining("sign in"),
      });
      expect(JSON.stringify(response.structuredContent)).not.toContain("private provider detail");
    }
  });

  it("is refused outside the grant exactly as for a computer that does not exist", async ({
    storeFixture,
  }) => {
    const { create, tasks, hiddenComputer } = await sleeping(storeFixture, true);
    const hidden = await create({ computerId: hiddenComputer });
    const absent = await create({ computerId: createId("device") });
    expect(hidden.isError).toBe(true);
    expect(JSON.stringify(hidden)).toBe(JSON.stringify(absent));
    expect(JSON.stringify(hidden)).not.toMatch(/asleep|wake/iu);
    expect(await tasks()).toEqual([]);
    expect(await storeFixture.store.listPendingCommands()).toEqual([]);
  });

  it("is refused on a sleeping Mac as before", async ({ storeFixture }) => {
    const { create, tasks } = await sleeping(storeFixture, false);
    expect(errorText(await create())).toMatch(/isn’t connected/u);
    expect(await tasks()).toEqual([]);
    expect(await storeFixture.store.listPendingCommands()).toEqual([]);
  });
});
