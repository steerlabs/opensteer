import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  HarnessIdSchema,
  includedAiModel,
  includedAiName,
  includedAiProvider,
  ModelSelectionSchema,
} from "@opensteer/core";
import { describeStore, testReadyHarnessCatalog } from "@opensteer/database/test-support/store";
import { expect, onTestFinished, vi } from "vitest";
import { AccountRetry } from "../access/account-retry.js";
import { MainComputerLeaseKeeper } from "../main-computer/lease-keeper.js";
import { databaseMainComputerState } from "../main-computer/main-computer-state.js";
import {
  FakeMainComputerAccount,
  ManualLeaseClock,
} from "../main-computer/main-computer.test-support.js";
import { ResourceRevisions } from "../runtime/personal-resource-revisions.js";
import { PersonalResources } from "../server/personal-resources.js";
import { createStartupReadyCatalogStore } from "./harness-catalogs.js";
import { availableIncluded, dispatchRefusal, loadHomeAiPolicy } from "./included-ai.js";
import { newTaskSelection } from "./new-task-selection.js";

function fixtureIncludedGrant(expiresInSeconds = 600): string {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + expiresInSeconds;
  const sig = "a".repeat(43);
  return JSON.stringify({
    name: includedAiName,
    model: includedAiModel,
    origin: "https://10.0.0.1:4000",
    ca: "-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n",
    token: `ia1.cc_00000000-0000-4000-8000-000000000001.${now}.${exp}.${sig}`,
  });
}

describeStore("A personal Linux Home before its first renewal", (it) => {
  for (const remembered of [true, false]) {
    it(`queues on the chosen free model and keeps the list across restart ${remembered ? "with" : "without"} a previous answer`, async ({
      storeFixture,
    }) => {
      const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
      const { environmentId, harnessInstance, deploymentId, hostInstanceId, userId, agentHome } =
        await createRunFixture("personal-restart");
      const place = {
        deploymentId,
        computerId: "fixture",
        dataDirectory: join(agentHome.path, "host"),
      };
      const account = new FakeMainComputerAccount();
      const start = async (home = place) => {
        const ai = await loadHomeAiPolicy(environmentId, home);
        const keeper = new MainComputerLeaseKeeper({
          account,
          state: databaseMainComputerState(database),
          deploymentId,
          hostInstanceId,
          kind: "cloud-computer",
          fallbackName: () => "",
          linked: async () => true,
          beforeAiLease: ai.beforeLease,
          onIncludedAi: ai.receive,
        });
        onTestFinished(() => keeper.close());
        await keeper.start();
        return { ai, keeper };
      };
      // An upgrade from a Home without a marker has the same saved inventory.
      const first = await start(
        remembered ? place : { ...place, dataDirectory: join(agentHome.path, "previous") },
      );
      const harnessInstanceId = harnessInstance.id;
      const modelSelection = ModelSelectionSchema.parse({
        modelId: "hy4-flash-free",
        providerId: "opencode",
        options: {},
      });
      const selection = { environmentId, harnessInstanceId, modelSelection };
      const ready = testReadyHarnessCatalog(harnessInstanceId);
      if (ready.status !== "ready") throw new Error("Expected a ready fixture");
      const free = {
        ...ready.models[0]!,
        modelId: modelSelection.modelId,
        providerId: modelSelection.providerId,
        isDefault: false,
      };
      const catalog = { ...ready, models: [...ready.models, free] };
      const record = (ai: typeof first.ai) =>
        createStartupReadyCatalogStore(store, {
          filter: ai.filter,
          onTransientErrorSuppressed: () => {},
        }).recordHarnessCatalogs({
          environmentId,
          connectionGeneration: 1,
          inspectedAt: Date.now(),
          catalogs: [catalog],
          expectedRevisions: new Map([[harnessInstanceId, harnessInstance.runtimeRevision]]),
        });
      await record(first.ai);
      const { thread } = await store.createThread({
        ...selection,
        createdBy: userId,
        idempotencyKey: "chosen-model",
        title: "Keep this choice",
      });
      const saved = await store.rememberExecutionChoice(userId, {
        selection,
        picked: true,
        defaultModel: { driverKind: ready.driverKind, modelSelection },
      });
      first.keeper.close();
      account.reachable = false;
      const { ai, keeper } = await start();
      expect(ai.pending()).toBe(!remembered);
      expect(ai.policyFor(environmentId)).toBeUndefined();
      expect(await record(ai)).toEqual(remembered ? [catalog] : []);
      expect(await store.getHarnessCatalog(environmentId, harnessInstanceId)).toMatchObject({
        models: catalog.models,
      });
      expect(await newTaskSelection(store, userId, environmentId)).toMatchObject({
        harnessInstanceId,
        modelSelection,
      });

      const { command } = await enqueueHumanTrigger({
        threadId: thread.id,
        requestedBy: userId,
        idempotencyKey: "before-renewal",
        content: [{ type: "text", text: "Keep going" }],
      });
      expect(await store.claimCommand(command.id, "waiting")).toBeNull();
      expect(await store.getExecutionPreferences(userId)).toEqual(saved);
      account.reachable = true;
      await keeper.renewNow();
      expect(ai.pending()).toBe(false);
      expect(await store.claimCommand(command.id, "after-renewal")).not.toBeNull();
      const { run } = await store.loadRunDispatchContext(command.id);
      expect(run.modelSelection).toEqual(modelSelection);
      expect(
        dispatchRefusal(ai.policyFor(environmentId), harnessInstance, run.modelSelection, free),
      ).toBeUndefined();
      expect(await store.getExecutionPreferences(userId)).toEqual(saved);
    });
  }

  for (const situation of ["restart-with-guest-marker", "after-lease-pause"] as const) {
    it(`admits a waiting guest included-AI command claimed between lease commit and onIncludedAi (${situation})`, async ({
      storeFixture,
    }) => {
      const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
      const { environmentId, deploymentId, hostInstanceId, userId, agentHome } =
        await createRunFixture(`guest-grant-gap-${situation}`);
      const place = {
        deploymentId,
        computerId: "fixture",
        dataDirectory: join(agentHome.path, "host"),
      };
      const grant = fixtureIncludedGrant();
      const account = new FakeMainComputerAccount();
      account.includedAi = grant;
      const clock = new ManualLeaseClock(Date.now());
      const includedHarness = await store.createHarnessInstance({
        config: { includedAi: true },
        driverKind: HarnessIdSchema.parse("pi"),
        environmentId,
        name: includedAiName,
        sourceId: "anthropic",
        stateKind: "isolated",
      });
      const includedSelection = ModelSelectionSchema.parse({
        modelId: includedAiModel,
        providerId: includedAiProvider,
        options: {},
      });
      const includedModel = {
        modelId: includedAiModel,
        providerId: includedAiProvider,
      };
      const { thread } = await store.createThread({
        environmentId,
        harnessInstanceId: includedHarness.id,
        modelSelection: includedSelection,
        createdBy: userId,
        idempotencyKey: `included-${situation}`,
        title: "Included AI task",
      });

      const baseState = databaseMainComputerState(database);
      let afterLeaseCommit: (() => Promise<void>) | undefined;
      const wrappedState: typeof baseState = {
        ...baseState,
        async recordLeaseRenewed(input) {
          const row = await baseState.recordLeaseRenewed(input);
          if (row && afterLeaseCommit) {
            const hook = afterLeaseCommit;
            afterLeaseCommit = undefined;
            await hook();
          }
          return row;
        },
      };

      const received: Array<{ readonly lease: string | undefined; readonly changed: boolean }> = [];
      const openKeeper = async (state = baseState) => {
        const ai = await loadHomeAiPolicy(environmentId, place);
        const keeper = new MainComputerLeaseKeeper({
          account,
          clock,
          retry: new AccountRetry(() => 60_000),
          state,
          deploymentId,
          hostInstanceId,
          kind: "cloud-computer",
          fallbackName: () => "",
          linked: async () => true,
          beforeAiLease: ai.beforeLease,
          onIncludedAi: (lease) => {
            const outcome = ai.receive(lease);
            received.push({ lease, changed: outcome.changed });
          },
        });
        onTestFinished(() => keeper.close());
        await keeper.start();
        return { ai, keeper };
      };

      let ai: Awaited<ReturnType<typeof openKeeper>>["ai"];
      let keeper: Awaited<ReturnType<typeof openKeeper>>["keeper"];
      if (situation === "restart-with-guest-marker") {
        const first = await openKeeper(baseState);
        first.keeper.close();
        received.length = 0;
        account.reachable = false;
        ({ ai, keeper } = await openKeeper(wrappedState));
        expect(ai.policyFor(environmentId)).toEqual({ ownKeyOnly: true, ended: true });
      } else {
        ({ ai, keeper } = await openKeeper(wrappedState));
        expect(availableIncluded(ai.policyFor(environmentId))).toBe(true);
        account.reachable = false;
        clock.wallMs += 2 * 3_600_000;
        await keeper.renewNow();
        await keeper.renewNow();
        expect(ai.policyFor(environmentId)).toEqual({ ended: true });
        received.length = 0;
      }

      const { command } = await enqueueHumanTrigger({
        threadId: thread.id,
        requestedBy: userId,
        idempotencyKey: `waiting-in-gap-${situation}`,
        content: [{ type: "text", text: "Continue work" }],
      });
      expect(await store.claimCommand(command.id, "while-held")).toBeNull();

      let inGapClaimed = false;
      let inGapOnIncludedCount = -1;
      let inGapEnded: boolean | undefined = true;
      let inGapRefusal: string | undefined = "not-checked";
      let inGapAvailable = false;
      afterLeaseCommit = async () => {
        inGapOnIncludedCount = received.length;
        const claimed = await store.claimCommand(command.id, "in-gap");
        inGapClaimed = claimed !== null;
        const policy = ai.policyFor(environmentId);
        inGapEnded = policy?.ended;
        inGapAvailable = availableIncluded(policy);
        inGapRefusal = dispatchRefusal(policy, includedHarness, includedSelection, includedModel);
      };

      account.reachable = true;
      account.includedAi = grant;
      await keeper.renewNow();

      expect(inGapClaimed).toBe(true);
      expect(inGapOnIncludedCount).toBe(0);
      expect(inGapEnded).toBeUndefined();
      expect(inGapAvailable).toBe(true);
      expect(inGapRefusal).toBeUndefined();
      expect(received).toEqual([{ lease: grant, changed: true }]);
      const markerText = await readFile(join(place.dataDirectory, "home-ai-policy"), "utf8");
      expect(markerText).toBe(JSON.stringify([deploymentId, place.computerId, "guest"]));
      expect(markerText).not.toContain("ia1.cc_");
    });
  }

  it("never admits an included-AI command when included AI has ended or lease recording fails", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { environmentId, deploymentId, hostInstanceId, userId, agentHome } =
      await createRunFixture("guest-grant-ended-and-rollback");
    const place = {
      deploymentId,
      computerId: "fixture",
      dataDirectory: join(agentHome.path, "host"),
    };
    const grant = fixtureIncludedGrant();
    const account = new FakeMainComputerAccount();
    account.includedAi = grant;
    const includedHarness = await store.createHarnessInstance({
      config: { includedAi: true },
      driverKind: HarnessIdSchema.parse("pi"),
      environmentId,
      name: includedAiName,
      sourceId: "anthropic",
      stateKind: "isolated",
    });
    const includedSelection = ModelSelectionSchema.parse({
      modelId: includedAiModel,
      providerId: includedAiProvider,
      options: {},
    });
    const includedModel = {
      modelId: includedAiModel,
      providerId: includedAiProvider,
    };
    const { thread } = await store.createThread({
      environmentId,
      harnessInstanceId: includedHarness.id,
      modelSelection: includedSelection,
      createdBy: userId,
      idempotencyKey: "included-counter",
      title: "Counter test",
    });

    const baseState = databaseMainComputerState(database);
    let failNextWrite: "throw" | "null" | null = null;
    let afterLeaseCommit: (() => Promise<void>) | undefined;
    const wrappedState: typeof baseState = {
      ...baseState,
      async recordLeaseRenewed(input) {
        if (failNextWrite === "throw") {
          failNextWrite = null;
          throw new Error("database unavailable");
        }
        if (failNextWrite === "null") {
          failNextWrite = null;
          return undefined;
        }
        const row = await baseState.recordLeaseRenewed(input);
        if (row && afterLeaseCommit) {
          const hook = afterLeaseCommit;
          afterLeaseCommit = undefined;
          await hook();
        }
        return row;
      },
    };

    const received: (string | undefined)[] = [];
    const ai = await loadHomeAiPolicy(environmentId, place);
    const keeper = new MainComputerLeaseKeeper({
      account,
      retry: new AccountRetry(() => 60_000),
      state: wrappedState,
      deploymentId,
      hostInstanceId,
      kind: "cloud-computer",
      fallbackName: () => "",
      linked: async () => true,
      beforeAiLease: ai.beforeLease,
      onIncludedAi: (lease) => {
        received.push(lease);
        ai.receive(lease);
      },
    });
    onTestFinished(() => keeper.close());

    const refusal = () =>
      dispatchRefusal(
        ai.policyFor(environmentId),
        includedHarness,
        includedSelection,
        includedModel,
      );

    // 1. First boot with a valid grant, but recording the lease throws: rollback must drop the grant.
    failNextWrite = "throw";
    await keeper.start();
    const { command: firstCommand } = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      idempotencyKey: "after-failed-first-write",
      content: [{ type: "text", text: "Blocked while write failed" }],
    });
    expect(await store.claimCommand(firstCommand.id, "failed-write")).toBeNull();
    expect(availableIncluded(ai.policyFor(environmentId))).toBe(false);
    expect(refusal()).toMatch(/has ended/u);
    expect(received).toEqual(["ended"]);

    // 2. Recording the lease returns undefined: rollback must again drop the grant.
    received.length = 0;
    failNextWrite = "null";
    await keeper.renewNow();
    expect(availableIncluded(ai.policyFor(environmentId))).toBe(false);
    expect(refusal()).toMatch(/has ended/u);
    expect(received).toEqual(["ended"]);

    // 3. Account answers "ended" while recording fails, then while recording succeeds: never admitted in gap or after.
    account.includedAi = "ended";
    failNextWrite = "throw";
    await keeper.renewNow();
    expect(availableIncluded(ai.policyFor(environmentId))).toBe(false);
    expect(refusal()).toMatch(/has ended/u);

    let inGapEndedRefusal: string | undefined;
    afterLeaseCommit = async () => {
      inGapEndedRefusal = refusal();
    };
    await keeper.renewNow();
    expect(inGapEndedRefusal).toMatch(/has ended/u);
    expect(refusal()).toMatch(/has ended/u);

    // 4. Even after holding a live grant, an Account answer of "ended" revokes it even if lease write fails.
    account.includedAi = grant;
    await keeper.renewNow();
    expect(availableIncluded(ai.policyFor(environmentId))).toBe(true);
    account.includedAi = "ended";
    failNextWrite = "throw";
    await keeper.renewNow();
    expect(availableIncluded(ai.policyFor(environmentId))).toBe(false);
    expect(refusal()).toMatch(/has ended/u);
  });

  it("keeps a guest included-AI request admitted across a transient lease write failure while 10 minutes remain", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { environmentId, deploymentId, hostInstanceId, userId, agentHome } =
      await createRunFixture("guest-transient-write-error-while-leased");
    const place = {
      deploymentId,
      computerId: "fixture",
      dataDirectory: join(agentHome.path, "host"),
    };
    const grant1 = fixtureIncludedGrant(600);
    const grant2 = fixtureIncludedGrant(900);
    const account = new FakeMainComputerAccount();
    account.includedAi = grant1;
    const clock = new ManualLeaseClock(Date.now());
    const includedHarness = await store.createHarnessInstance({
      config: { includedAi: true },
      driverKind: HarnessIdSchema.parse("pi"),
      environmentId,
      name: includedAiName,
      sourceId: "anthropic",
      stateKind: "isolated",
    });
    const includedSelection = ModelSelectionSchema.parse({
      modelId: includedAiModel,
      providerId: includedAiProvider,
      options: {},
    });
    const includedModel = {
      modelId: includedAiModel,
      providerId: includedAiProvider,
    };
    const { thread } = await store.createThread({
      environmentId,
      harnessInstanceId: includedHarness.id,
      modelSelection: includedSelection,
      createdBy: userId,
      idempotencyKey: "included-transient-db-error",
      title: "Transient DB write error",
    });

    const baseState = databaseMainComputerState(database);
    let failNextWrite = false;
    const wrappedState: typeof baseState = {
      ...baseState,
      async recordLeaseRenewed(input) {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error("transient database error");
        }
        return baseState.recordLeaseRenewed(input);
      },
    };
    const received: (string | undefined)[] = [];
    const ai = await loadHomeAiPolicy(environmentId, place);
    const keeper = new MainComputerLeaseKeeper({
      account,
      clock,
      retry: new AccountRetry(() => 60_000),
      state: wrappedState,
      deploymentId,
      hostInstanceId,
      kind: "cloud-computer",
      fallbackName: () => "",
      linked: async () => true,
      beforeAiLease: ai.beforeLease,
      onIncludedAi: (lease) => {
        received.push(lease);
        ai.receive(lease);
      },
    });
    onTestFinished(() => keeper.close());
    await keeper.start();
    expect(availableIncluded(ai.policyFor(environmentId))).toBe(true);

    // Move to 10 minutes before the current lease expires, then fail one renewal DB write.
    clock.advance(45 * 60_000);
    received.length = 0;
    account.includedAi = grant2;
    failNextWrite = true;
    await keeper.renewNow();

    expect(received).toEqual([]);
    const { command } = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      idempotencyKey: "after-transient-write-error",
      content: [{ type: "text", text: "Run while prior lease still holds" }],
    });
    expect(await store.claimCommand(command.id, "still-leased")).not.toBeNull();
    const policy = ai.policyFor(environmentId);
    expect(availableIncluded(policy)).toBe(true);
    expect(policy?.grant).toBe(grant1);
    expect(
      dispatchRefusal(policy, includedHarness, includedSelection, includedModel),
    ).toBeUndefined();
  });

  for (const next of ["guest", "personal"]) {
    it(`keeps the AI list readable when the switch to ${next} fails to record`, async ({
      storeFixture,
    }) => {
      const { store, database, createRunFixture, recordReadyHarnessCatalog } = storeFixture;
      const { environmentId, harnessInstance, deploymentId, hostInstanceId, userId, agentHome } =
        await createRunFixture("catalog-renewal");
      await recordReadyHarnessCatalog(environmentId, harnessInstance);
      const place = {
        deploymentId,
        computerId: "fixture",
        dataDirectory: join(agentHome.path, "host"),
      };
      const ai = await loadHomeAiPolicy(environmentId, place);
      const account = new FakeMainComputerAccount();
      const state = databaseMainComputerState(database);
      const keeper = new MainComputerLeaseKeeper({
        account,
        state,
        retry: new AccountRetry(() => 60_000),
        deploymentId,
        hostInstanceId,
        kind: "cloud-computer",
        fallbackName: () => "",
        linked: async () => true,
        beforeAiLease: ai.beforeLease,
        onIncludedAi: ai.receive,
      });
      onTestFinished(() => keeper.close());
      const resources = new PersonalResources(
        {
          store,
          resourceRevisions: new ResourceRevisions(() => undefined),
          aiCatalogPending: ai.pending,
          includedPolicy: ai.policyFor,
          runners: {
            identityForEnvironment: () => undefined,
            offeredAgents: () => undefined,
            startsAnew: () => false,
            agentsStoppedSince: () => null,
          },
        } as never,
        async () => [],
      );
      const list = () => resources.detail(userId, { kind: "harness-catalog" });
      await expect(list()).rejects.toMatchObject({ code: "conflict" });
      const grant = fixtureIncludedGrant();
      account.includedAi = next === "guest" ? undefined : grant;
      await keeper.start();
      const before = await list();
      expect(before.data).toMatchObject({
        environments: [{ harnessCatalogs: [{ harnessInstanceId: harnessInstance.id }] }],
      });

      account.includedAi = next === "guest" ? grant : undefined;
      let duringWrite: ReturnType<typeof ai.current>;
      vi.spyOn(state, "recordLeaseRenewed").mockImplementationOnce(async () => {
        duringWrite = ai.current();
        throw new Error("database down");
      });
      await keeper.renewNow();
      const after = await list();
      // The same catalogs are readable, now under guest restrictions in both directions.
      expect(after).toMatchObject(before);
      expect(after.data).toMatchObject({ environments: [{ guestComputer: true }] });
      expect(duringWrite).toMatchObject({ ended: true });
      expect(ai.pending(environmentId)).toBe(false);
      expect(ai.current()).toMatchObject({ ended: true });
      expect(ai.current()?.grant).toBeUndefined();
      // A failed renewal is not confirmation that included AI has ended.
      expect(ai.includedAccount(environmentId)).toBe("managed");
      const restarted = await loadHomeAiPolicy(environmentId, place);
      expect(restarted.current()).toEqual({ ended: true, ownKeyOnly: true });
      expect(restarted.includedAccount(environmentId)).toBe("managed");

      await keeper.renewNow();
      expect(ai.pending()).toBe(false);
      expect(ai.current()?.grant).toBe(account.includedAi);
      if (next === "personal") {
        expect(ai.current()).toBeUndefined();
        expect((await loadHomeAiPolicy(environmentId, place)).current()).toBeUndefined();
      }
    });
  }

  it("refreshes stored free-model catalogs when a personal Home becomes a guest", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture } = storeFixture;
    const { environmentId, harnessInstance, deploymentId, hostInstanceId, userId, agentHome } =
      await createRunFixture("personal-to-guest-revisit");
    const place = {
      deploymentId,
      computerId: "fixture",
      dataDirectory: join(agentHome.path, "host"),
    };
    const account = new FakeMainComputerAccount();
    const ai = await loadHomeAiPolicy(environmentId, place);
    const refreshes: string[][] = [];
    const keeper = new MainComputerLeaseKeeper({
      account,
      retry: new AccountRetry(() => 60_000),
      state: databaseMainComputerState(database),
      deploymentId,
      hostInstanceId,
      kind: "cloud-computer",
      fallbackName: () => "",
      linked: async () => true,
      beforeAiLease: ai.beforeLease,
      onIncludedAi: (lease) => {
        const outcome = ai.receive(lease);
        if (outcome.refresh.length) refreshes.push([...outcome.refresh]);
      },
    });
    onTestFinished(() => keeper.close());
    await keeper.start();

    const harnessInstanceId = harnessInstance.id;
    const ready = testReadyHarnessCatalog(harnessInstanceId);
    if (ready.status !== "ready") throw new Error("Expected a ready fixture");
    const freeSelection = ModelSelectionSchema.parse({
      modelId: "hy4-flash-free",
      providerId: "opencode",
      options: {},
    });
    const freeModel = {
      ...ready.models[0]!,
      modelId: freeSelection.modelId,
      providerId: freeSelection.providerId,
      isDefault: true,
    };
    const freeOnlyCatalog = { ...ready, models: [freeModel] };
    const record = () =>
      createStartupReadyCatalogStore(store, {
        filter: ai.filter,
        onTransientErrorSuppressed: () => {},
      }).recordHarnessCatalogs({
        environmentId,
        connectionGeneration: 1,
        inspectedAt: Date.now(),
        catalogs: [freeOnlyCatalog],
        expectedRevisions: new Map([[harnessInstanceId, harnessInstance.runtimeRevision]]),
      });

    await record();
    expect((await newTaskSelection(store, userId, environmentId))?.modelSelection.modelId).toBe(
      "hy4-flash-free",
    );

    refreshes.length = 0;
    account.includedAi = "key-only";
    await keeper.renewNow();
    expect(refreshes).toEqual([[harnessInstanceId]]);
    await record();
    expect(await newTaskSelection(store, userId, environmentId)).toBeNull();
  });
});
