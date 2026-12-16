import { randomUUID } from "node:crypto";
import { createId, ModelIdSchema, type ThreadAccessMode } from "@opensteer/core";
import { AgentConnectionStore, personalComputerGrant } from "@opensteer/database";
import {
  describeStore,
  enrollTestRunner,
  testModelSelection,
  testReadyHarnessCatalog,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import {
  machineAccessPolicyDefault,
  RunnerConnectionIdSchema,
  type HarnessInstanceCatalog,
} from "@opensteer/protocol";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import { runnerEnrollmentIssuance } from "../agents/runner-authenticator.js";
import { managedWorkspaceComputer } from "../identity/managed-workspace.js";
import {
  connection,
  errorText,
  expectUnknownTool,
  lastService,
  serveMcp,
} from "./connection-caller.test-support.js";

const tool = "opensteer_task_create";
const args = { title: "Linux task", message: "Start work", operationKey: "start-work" };

/** Real enrollment checks, connection standing, command admission and receipts.
 * Only Account's POST and the Linux Runner's returning state are simulated. */
async function scenario(fixture: StoreFixture, primary = true) {
  const { store, database } = fixture;
  const f = await fixture.createRunFixture("managed-main");
  const { userId, environmentId, runnerId, harnessInstance } = f;
  const accountOrigin = new URL("https://account.example.test");
  const idempotencyKey = "managed-workspace-" + randomUUID();
  const { requestFingerprint } = runnerEnrollmentIssuance({
    name: "Main computer",
    allowedModules: ["agents", "shell"],
    lifetimeSeconds: 300,
    runnerKind: "main",
    createdBy: userId,
    purpose: "initial-main",
    idempotencyKey,
  });
  const now = new Date();
  await database
    .insertInto("runnerEnrollments")
    .values({
      id: "ren_" + randomUUID(),
      name: "Main computer",
      runnerId,
      tokenHash: "sha256:managed-main-fixture",
      allowedModules: sql`'["agents","shell"]'::jsonb`,
      createdBy: userId,
      runnerKind: "main",
      ownerKind: "deployment",
      ownerUserId: null,
      idempotencyKey,
      requestFingerprint,
      createdAt: now,
      consumedAt: now,
      expiresAt: now,
    })
    .execute();
  await database
    .insertInto("personalRemoteAccountLink")
    .values({
      singletonKey: "opensteer-account",
      challengeId: "phc_" + randomUUID(),
      grantId: "phg_" + randomUUID(),
      issuer: accountOrigin.origin,
      hostCredential: "fixture",
      linkGeneration: "g".repeat(43),
      state: "active",
      subject: "acct_" + randomUUID(),
      linkedAt: now,
      updatedAt: now,
    })
    .execute();
  const state = {
    connected: false,
    attached: false,
    stopped: false,
    runnerId,
    catalog: undefined as HarnessInstanceCatalog | undefined,
    modes: ["approval-required"] as ThreadAccessMode[],
  };
  const connected = () => state.connected;
  const connectionId = RunnerConnectionIdSchema.parse("rcn_" + randomUUID());
  const runners = {
    isAttached: () => state.attached,
    isRunnerConnected: (id: typeof runnerId) => state.connected && state.runnerId === id,
    areAgentsStopped: () => state.stopped,
    agentsStoppedSince: () => (state.stopped ? now : null),
    identityForEnvironment: () =>
      state.connected ? { runnerId: state.runnerId, connectionId } : undefined,
    takesNewRuns: vi.fn(() => state.connected && state.attached && !state.stopped),
    canRunHarness: () => true,
    harnessAccessModes: () => state.modes,
    catalogForHarness: vi.fn(() => state.catalog),
  };
  const post = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }));
  const workspace = managedWorkspaceComputer({
    accountOrigin,
    authority: {
      deploymentId: f.deploymentId,
      canonicalOrigin: "https://home.example.test",
      hostKeyFingerprint: "sha256:" + "a".repeat(43),
    },
    cloudComputerId: "cc_0192f4a1-1111-4000-8000-000000000001",
    generation: 1,
    oidc: { clientId: "test", clientSecret: "fixture" },
    ...(primary ? { mainEnvironment: environmentId } : {}),
    database,
    runners,
    fetch: post,
    reread: vi.fn(),
  });
  const url = await serveMcp(fixture, {
    connected,
    ...(workspace.taskMain ? { managedTaskComputer: { main: workspace.taskMain, runners } } : {}),
  });
  const agent = await connection(store, url, {
    accessMode: "approval-required",
    userId,
    grant: { scope: "selected", tasks: true, resources: [] },
  });
  const create = (extra: Record<string, unknown> = {}) =>
    agent.client.callTool({ name: tool, arguments: { ...args, ...extra } });
  const newTasks = () =>
    database.selectFrom("threads").selectAll().where("id", "!=", f.threadId).execute();
  const ready = () => {
    state.connected = state.attached = true;
    state.catalog = testReadyHarnessCatalog(harnessInstance.id);
  };
  const posted = () => vi.waitFor(() => expect(post).toHaveBeenCalledOnce(), { timeout: 5_000 });
  return { f, state, runners, post, posted, url, agent, create, newTasks, ready };
}

describeStore("new connected-agent work on the personal Linux main", (it) => {
  it("advertises the cost without waking, then waits for attachment and the new catalog, once per key", async ({
    storeFixture,
  }) => {
    const { f, state, runners, post, posted, agent, create, newTasks } =
      await scenario(storeFixture);
    const description = (await agent.client.listTools()).tools.find(
      ({ name }) => name === tool,
    )?.description;
    expect(description).toMatch(/wakes.*compute.*operationKey/u);
    const caller = await lastService!.options.callers.authenticate(agent.token);
    await lastService!.authorizeReplay(caller, tool, args);
    expect((await agent.client.callTool({ name: "discover", arguments: {} })).isError).not.toBe(
      true,
    );
    expect(post).not.toHaveBeenCalled();

    const both = Promise.all([create(), create()]);
    await posted();
    state.connected = true;
    await vi.waitFor(() => expect(runners.takesNewRuns).toHaveBeenCalled());
    expect(await newTasks()).toEqual([]);
    state.attached = true;
    await vi.waitFor(() => expect(runners.catalogForHarness).toHaveBeenCalled());
    expect(await newTasks()).toEqual([]);
    state.catalog = testReadyHarnessCatalog(f.harnessInstance.id);
    const [first, second] = await both;
    expect(first.isError, JSON.stringify(first.content)).not.toBe(true);
    expect(second.structuredContent).toEqual(first.structuredContent);
    state.connected = state.attached = false;
    expect((await create()).structuredContent).toEqual(first.structuredContent);
    expect(errorText(await create({ title: "Different" }))).toMatch(/idempotency/u);
    expect(post).toHaveBeenCalledOnce();
    expect(await newTasks()).toMatchObject([
      {
        originConnectionId: agent.id,
        environmentId: f.environmentId,
        harnessInstanceId: f.harnessInstance.id,
        modelSelection: testModelSelection,
        accessMode: "approval-required",
      },
    ]);
    expect(await storeFixture.database.selectFrom("runs").select("id").execute()).toHaveLength(1);
  });

  it("wakes an explicitly named main, but does not post again for a running computer", async ({
    storeFixture,
  }) => {
    const { f, post, posted, create, newTasks, ready } = await scenario(storeFixture);
    const computerId = await storeFixture.store.requireSelfDeviceId(f.runnerId);
    const pending = create({ computerId });
    await posted();
    ready();
    expect((await pending).isError).not.toBe(true);
    expect((await create({ operationKey: "second" })).isError).not.toBe(true);
    expect(await newTasks()).toHaveLength(2);
    expect(post).toHaveBeenCalledOnce();
  });

  it("never falls back to the main for a computer outside the grant", async ({ storeFixture }) => {
    const { store, database } = storeFixture;
    const { f, post, create, newTasks } = await scenario(storeFixture);
    const runnerId = createId("runner");
    await database
      .updateTable("personalRemoteAccess")
      .set({
        generation: 1,
        mode: "private",
        routeOrigin: "https://personal.example.test",
      })
      .execute();
    await enrollTestRunner(store, {
      allowedModules: personalComputerGrant,
      createdBy: f.userId,
      environmentId: createId("environment"),
      name: "Other computer",
      runnerId,
      runnerKind: "local",
      tokenSuffix: runnerId,
    });
    const computerId = await store.requireSelfDeviceId(runnerId);
    await database
      .updateTable("devices")
      .set({
        accessPolicy: sql`${JSON.stringify(machineAccessPolicyDefault)}::jsonb`,
      })
      .where("id", "=", computerId)
      .execute();
    const unknown = await create({ computerId: createId("device") });
    expect(unknown.isError).toBe(true);
    expect((await create({ computerId })).structuredContent).toEqual(unknown.structuredContent);
    expect(post).not.toHaveBeenCalled();
    expect(await newTasks()).toEqual([]);
  });

  it("never wakes on an invalid request, missing Tasks, a stopped caller or computer, or an invalid saved choice", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const { f, state, url, agent, create, post, newTasks } = await scenario(storeFixture);
    const other = await connection(store, url, {
      accessMode: "approval-required",
      userId: f.userId,
      grant: { scope: "selected", tasks: false, resources: [] },
    });
    await expectUnknownTool(other.client, tool, args);
    for (const invalid of [{ folder: "/outside" }, { model: testModelSelection }, { message: "" }])
      expect((await create(invalid)).isError).toBe(true);
    await database
      .updateTable("agentConnections")
      .set({ stoppedAt: new Date() })
      .where("id", "=", agent.id)
      .execute();
    expect((await create()).isError).toBe(true);
    await database
      .updateTable("agentConnections")
      .set({ stoppedAt: null })
      .where("id", "=", agent.id)
      .execute();
    state.stopped = true;
    expect((await create()).isError).toBe(true);
    state.stopped = false;
    state.connected = true;
    state.runnerId = createId("runner");
    expect((await create()).isError).toBe(true);
    state.connected = false;
    state.runnerId = f.runnerId;
    await store.rememberExecutionChoice(f.userId, {
      selection: {
        environmentId: f.environmentId,
        harnessInstanceId: f.harnessInstance.id,
        modelSelection: {
          ...testModelSelection,
          modelId: ModelIdSchema.parse("no-longer-offered"),
        },
      },
    });
    expect((await create()).isError).toBe(true);
    await store.updateHarnessInstance({ id: f.harnessInstance.id, enabled: false });
    expect((await create()).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
    expect(await newTasks()).toEqual([]);
  });

  it("preserves an Account manual stop, including during the wake cooldown", async ({
    storeFixture,
  }) => {
    const { post, create, agent, newTasks } = await scenario(storeFixture);
    post.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect(errorText(await create())).toMatch(/stopped manually/u);
    await expect(
      lastService!.callTool(agent.token, tool, args, { operationKey: args.operationKey }),
    ).rejects.toMatchObject({ reason: "workspace-stopped", retryable: false });
    expect(post).toHaveBeenCalledOnce();
    expect(await newTasks()).toEqual([]);
  });

  it("returns a retryable timeout with no deferred work and accepts the same operationKey after boot", async ({
    storeFixture,
  }) => {
    const { post, posted, create, newTasks, ready } = await scenario(storeFixture);
    // Fire just this call's deadline after its POST. PostgreSQL and MCP use real timers.
    let expire: (() => void) | undefined;
    const realTimeout = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...params: unknown[]
    ) => {
      if (ms === 25_000) expire = () => callback(...params);
      return realTimeout(callback, ms, ...params);
    }) as typeof setTimeout);
    const starting = create();
    try {
      await posted();
    } finally {
      timer.mockRestore();
    }
    expect(expire).toBeDefined();
    expire!();
    expect((await starting).structuredContent).toMatchObject({
      error: {
        code: "computer_offline",
        message: expect.stringContaining("No task"),
        next: expect.stringContaining("same operationKey"),
      },
    });
    ready();
    expect(await newTasks()).toEqual([]);
    const created = await create();
    expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
    expect(await newTasks()).toHaveLength(1);
    expect(post).toHaveBeenCalledOnce();
  });

  it.for([
    "revoked",
    "Tasks withdrawn",
    "runner replaced",
    "Agents stopped",
    "unlinked",
    "mode incompatible",
    "model unavailable",
    "native model changed",
    "account changed",
    "default changed",
  ] as const)(
    "refuses a returning computer if %s during boot",
    async (change, { storeFixture }) => {
      const { database, store } = storeFixture;
      const { f, state, agent, create, newTasks, ready, posted } = await scenario(storeFixture);
      const pending = create();
      await posted();
      if (change === "revoked") await agent.revoke();
      if (change === "Tasks withdrawn")
        await new AgentConnectionStore(database).update(f.userId, {
          connectionId: agent.id,
          expectedRevision: 1,
          grant: { scope: "selected", tasks: false, resources: [] },
        });
      if (change === "unlinked") await database.deleteFrom("personalRemoteAccountLink").execute();
      if (change === "account changed")
        await database
          .updateTable("harnessInstances")
          .set({ runtimeRevision: f.harnessInstance.runtimeRevision + 1 })
          .where("id", "=", f.harnessInstance.id)
          .execute();
      if (change === "default changed") {
        const account = await store.createHarnessInstance({
          config: {},
          driverKind: f.harnessInstance.driverKind,
          enabled: true,
          environmentId: f.environmentId,
          name: "Another engine",
          stateKind: "isolated",
        });
        await store.recordHarnessCatalogs({
          catalogs: [testReadyHarnessCatalog(account.id)],
          environmentId: f.environmentId,
          expectedRevisions: new Map([[account.id, account.runtimeRevision]]),
        });
        await store.rememberExecutionChoice(f.userId, {
          selection: {
            environmentId: f.environmentId,
            harnessInstanceId: account.id,
            modelSelection: testModelSelection,
          },
        });
      }
      ready();
      if (change === "runner replaced") state.runnerId = createId("runner");
      if (change === "Agents stopped") state.stopped = true;
      if (change === "mode incompatible") state.modes = ["full-access"];
      if (change === "model unavailable" && state.catalog?.status === "ready")
        state.catalog = { ...state.catalog, models: [] };
      if (change === "native model changed" && state.catalog?.status === "ready") {
        state.catalog = {
          ...state.catalog,
          models: state.catalog.models.map((model) => ({ ...model, nativeModelId: "other" })),
        };
        await store.recordHarnessCatalogs({
          catalogs: [state.catalog],
          environmentId: f.environmentId,
          expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
        });
      }
      const result = await pending;
      expect(result.isError, JSON.stringify(result.content)).toBe(true);
      expect(await newTasks()).toEqual([]);
    },
  );

  it.for(["connection", "computer"] as const)(
    "rechecks the %s in the create transaction",
    async (change, { storeFixture }) => {
      const { store } = storeFixture;
      const { f, agent, create, posted, ready, newTasks } = await scenario(storeFixture);
      const insert = store.createThread.bind(store);
      const commit = vi.spyOn(store, "createThread").mockImplementationOnce(async (input) => {
        if (change === "connection") await agent.revoke();
        else
          await store.database
            .updateTable("runners")
            .set({ revokedAt: new Date() })
            .where("id", "=", f.runnerId)
            .execute();
        return insert(input);
      });
      const pending = create();
      await posted();
      ready();
      expect((await pending).isError).toBe(true);
      expect(commit).toHaveBeenCalledOnce();
      expect(await newTasks()).toEqual([]);
    },
  );

  it("does not create a task after the client disconnects", async ({ storeFixture }) => {
    const { agent, newTasks, ready, posted } = await scenario(storeFixture);
    const controller = new AbortController();
    const pending = lastService!.callTool(agent.token, tool, args, {
      operationKey: args.operationKey,
      signal: controller.signal,
    });
    await posted();
    controller.abort();
    await expect(pending).rejects.toThrow();
    ready();
    expect(await newTasks()).toEqual([]);
  });

  it("keeps the offline refusal and tool description on a legacy Home", async ({
    storeFixture,
  }) => {
    const { agent, create, newTasks, post } = await scenario(storeFixture, false);
    const description = (await agent.client.listTools()).tools.find(
      ({ name }) => name === tool,
    )?.description;
    expect(description).not.toMatch(/wakes|paid compute/u);
    expect(errorText(await create())).toMatch(/isn’t connected/u);
    expect(await newTasks()).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });
});
