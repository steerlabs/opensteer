import { personTaskReader } from "./task-reader.js";
import type { OpensteerStore } from "./store.js";
import { createHash, randomUUID } from "node:crypto";
import {
  AllowedModelsSchema,
  emptyExecutionPreferences,
  executionHistoryLimit,
  HarnessIdSchema,
  ModelSelectionSchema,
  createId,
  type HarnessInstanceId,
} from "@opensteer/core";
import {
  HarnessInstanceCatalogSchema,
  maxHarnessInstancesPerEnvironment,
} from "@opensteer/protocol";
import { MAX_PENDING_TRIGGER_OCCURRENCES } from "@opensteer/triggers";
import { sql } from "kysely";
import { expect, vi } from "vitest";

import { acquireDeploymentAuthorityLease, admitTriggerControlRequest } from "./index.js";
import {
  describeStore,
  testModelSelection,
  testContinuationIdentity,
  pendingEvent,
} from "./store.integration.test-support.js";
async function initializeDeployment(store: OpensteerStore) {
  await store.ensureDeployment({
    canonicalOrigin: "http://127.0.0.1:4310",
    hostInstanceId: createId("hostInstance"),
    deploymentShape: { kind: "personal" },
  });
}
describeStore("PostgreSQL store", (it) => {
  it("trims a person's execution history to the limit, dropping the oldest", async ({
    storeFixture,
  }) => {
    const { store, createRunFixture } = storeFixture;
    const { userId } = await createRunFixture("profile-idempotency");
    const environmentId = createId("environment");
    const harnessInstanceId = createId("harnessInstance");
    const selectionFor = (index: number) => ({
      environmentId,
      harnessInstanceId,
      modelSelection: ModelSelectionSchema.parse({
        modelId: `model-${index}`,
        options: {},
        providerId: "openai",
      }),
    });
    let preferences = emptyExecutionPreferences;
    for (let index = 0; index <= executionHistoryLimit; index += 1) {
      preferences = await store.rememberExecutionChoice(userId, {
        selection: selectionFor(index),
      });
    }
    expect(preferences.history).toHaveLength(executionHistoryLimit);
    expect(preferences.history[0]).toEqual(selectionFor(executionHistoryLimit));
    expect(preferences.history.at(-1)).toEqual(selectionFor(1));
    await expect(store.getExecutionPreferences(userId)).resolves.toEqual(preferences);
  });
  it("applies model access on every catalog read without changing the Runner catalog", async ({
    storeFixture,
  }) => {
    const { store, createRunFixture } = storeFixture;
    const f = await createRunFixture("catalog-access");
    const catalog = HarnessInstanceCatalogSchema.parse({
      continuationIdentity: testContinuationIdentity,
      driverKind: f.harnessInstance.driverKind,
      harnessInstanceId: f.harnessInstance.id,
      status: "ready",
      models: ["one", "two"].map((modelId) => ({
        displayName: modelId,
        isDefault: modelId === "one",
        modelId,
        options: [],
        providerId: "openai",
      })),
    });
    await store.recordHarnessCatalogs({
      catalogs: [catalog],
      environmentId: f.environmentId,
      expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
    });
    const allowedModels = AllowedModelsSchema.parse([{ providerId: "openai", modelId: "two" }]);
    await store.rememberExecutionChoice(f.userId, { allowedModels });
    const own = { providedBy: null };
    expect((await store.getModelAccess())(own)).toMatchObject({ allowed: allowedModels });
    const get = () => store.getHarnessCatalog(f.environmentId, f.harnessInstance.id);
    const limited = await get();
    expect(limited?.models[0]?.unavailableReason).toContain("disabled");
    expect(limited?.models[1]?.unavailableReason).toBeUndefined();
    expect(
      (await store.listHarnessCatalogs([f.environmentId])).find(
        (c) => c.harnessInstanceId === f.harnessInstance.id,
      )?.catalog,
    ).toEqual(limited);
    await store.rememberExecutionChoice(f.userId, { allowedModels: null });
    expect((await store.getModelAccess())(own)).toMatchObject({ allowed: null, policy: null });
    expect(await get()).toEqual(catalog);
  });
  it("lets no superseded Runner connection erase or overwrite a newer catalog", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture } = storeFixture;
    const f = await createRunFixture("catalog-generation");
    const { connectionGeneration } = await database
      .selectFrom("executionEnvironments")
      .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
      .select("runners.connectionGeneration")
      .where("executionEnvironments.id", "=", f.environmentId)
      .executeTakeFirstOrThrow();
    const current = Number(connectionGeneration);
    const catalog = (modelId: string) =>
      HarnessInstanceCatalogSchema.parse({
        continuationIdentity: testContinuationIdentity,
        driverKind: f.harnessInstance.driverKind,
        harnessInstanceId: f.harnessInstance.id,
        models: [
          { displayName: modelId, isDefault: true, modelId, options: [], providerId: "openai" },
        ],
        status: "ready",
      });
    const record = (modelId: string, generation: number) =>
      store.recordHarnessCatalogs({
        catalogs: [catalog(modelId)],
        environmentId: f.environmentId,
        expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
        connectionGeneration: generation,
      });
    await expect(record("newer", current)).resolves.toHaveLength(1);
    // The older registration's follow-up arrives after the newer one recorded.
    await expect(record("older", current - 1)).resolves.toEqual([]);
    await store.discardHarnessCatalog(f.environmentId, f.harnessInstance.id, current - 1);
    await expect(
      store.getHarnessCatalog(f.environmentId, f.harnessInstance.id),
    ).resolves.toMatchObject({
      models: [expect.objectContaining({ modelId: "newer" })],
    });
  });
  it("does not publish a catalog after its profile revision changes or is removed", async ({
    storeFixture,
  }) => {
    const { store } = storeFixture;
    await initializeDeployment(store);
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    const harness = await store.createHarnessInstance({
      config: {
        model: "old",
      },
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Native",
      stateKind: "isolated",
    });
    const catalog = HarnessInstanceCatalogSchema.parse({
      continuationIdentity: testContinuationIdentity,
      driverKind: "native",
      harnessInstanceId: harness.id,
      models: [
        {
          displayName: "GPT-5.6 Sol",
          isDefault: true,
          modelId: "gpt-5.6-sol",
          options: [],
          providerId: "openai",
        },
      ],
      status: "ready",
    });
    const reconfigured = await store.updateHarnessInstance({
      config: {
        model: "new",
      },
      id: harness.id,
    });
    await expect(
      store.recordHarnessCatalogs({
        catalogs: [catalog],
        environmentId,
        expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
      }),
    ).resolves.toEqual([]);
    await expect(store.getHarnessCatalog(environmentId, harness.id)).resolves.toBeNull();
    await expect(
      store.recordHarnessCatalogs({
        catalogs: [catalog],
        environmentId,
        expectedRevisions: new Map([[harness.id, reconfigured.runtimeRevision]]),
      }),
    ).resolves.toEqual([catalog]);
    await expect(store.getHarnessCatalog(environmentId, harness.id)).resolves.toMatchObject({
      status: "ready",
    });
    const disabled = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Disabled",
      stateKind: "isolated",
    });
    const turnedOff = await store.updateHarnessInstance({
      id: disabled.id,
      enabled: false,
    });
    const elsewhere = await store.createEnvironment({
      kind: "local",
      name: "Elsewhere",
    });
    const foreign = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId: elsewhere,
      name: "Other owner",
      stateKind: "isolated",
    });
    await expect(
      store.recordHarnessCatalogs({
        environmentId,
        catalogs: [
          catalog,
          {
            ...catalog,
            harnessInstanceId: disabled.id,
          },
          {
            ...catalog,
            harnessInstanceId: foreign.id,
          },
        ],
        expectedRevisions: new Map([
          [harness.id, reconfigured.runtimeRevision],
          [disabled.id, turnedOff.runtimeRevision],
          [foreign.id, foreign.runtimeRevision],
        ]),
      }),
    ).resolves.toEqual([catalog]);
    expect(
      (await store.listHarnessCatalogs([environmentId, elsewhere])).map(
        (record) => record.harnessInstanceId,
      ),
    ).toEqual([harness.id]);
    await expect(
      store.recordHarnessCatalogs({
        environmentId,
        catalogs: [],
        expectedRevisions: new Map(),
      }),
    ).resolves.toEqual([]);
    await store.removeHarnessInstance(environmentId, harness.id);
    await expect(
      store.recordHarnessCatalogs({
        catalogs: [catalog],
        environmentId,
        expectedRevisions: new Map([[harness.id, reconfigured.runtimeRevision]]),
      }),
    ).resolves.toEqual([]);
    await expect(store.getHarnessCatalog(environmentId, harness.id)).resolves.toBeNull();
  });
  it("keeps harness instances environment-scoped and revisions runtime-specific", async ({
    storeFixture,
  }) => {
    const { store } = storeFixture;
    await initializeDeployment(store);
    const firstEnvironmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    const secondEnvironmentId = await store.createEnvironment({
      kind: "managed",
      name: "Cloud",
    });
    const harness = await store.createHarnessInstance({
      config: {
        endpoint: "https://one.invalid",
      },
      driverKind: HarnessIdSchema.parse("opencode"),
      environmentId: firstEnvironmentId,
      name: "OpenCode",
      stateKind: "isolated",
    });
    expect(harness).toMatchObject({
      environmentId: firstEnvironmentId,
      runtimeRevision: 1,
      stateKind: "isolated",
    });
    expect(
      await store.listHarnessInstances({
        environmentIds: [firstEnvironmentId],
        limit: 100,
      }),
    ).toHaveLength(1);
    expect(
      await store.listHarnessInstances({
        environmentIds: [secondEnvironmentId],
        limit: 100,
      }),
    ).toEqual([]);
    expect(
      await store.listHarnessInstances({
        environmentIds: [],
      }),
    ).toEqual([]);
    const renamed = await store.updateHarnessInstance({
      id: harness.id,
      name: "OpenCode Work",
    });
    expect(renamed).toMatchObject({
      name: "OpenCode Work",
      runtimeRevision: 1,
    });
    const reconfigured = await store.updateHarnessInstance({
      config: {
        endpoint: "https://two.invalid",
      },
      id: harness.id,
    });
    expect(reconfigured).toMatchObject({
      config: {
        endpoint: "https://two.invalid",
      },
      runtimeRevision: 2,
    });
    const disabled = await store.updateHarnessInstance({
      enabled: false,
      id: harness.id,
    });
    expect(disabled).toMatchObject({
      enabled: false,
      runtimeRevision: 2,
    });
    const reenabled = await store.updateHarnessInstance({
      enabled: true,
      id: harness.id,
    });
    expect(reenabled).toMatchObject({
      enabled: true,
      runtimeRevision: 2,
    });
    const removed = await store.removeHarnessInstance(firstEnvironmentId, harness.id);
    expect(removed).toMatchObject({
      enabled: false,
    });
    expect(removed.removedAt).toBeInstanceOf(Date);
    await expect(
      store.listHarnessInstances({
        environmentIds: [firstEnvironmentId],
      }),
    ).resolves.toEqual([]);
  });
  it("rejects stale model configuration writes and keeps the winning revision", async ({
    storeFixture,
  }) => {
    const { store } = storeFixture;
    await initializeDeployment(store);
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Model Mac",
    });
    const harness = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Endpoint",
      stateKind: "isolated",
    });
    const writes = await Promise.allSettled([
      store.updateHarnessInstance({
        id: harness.id,
        expectedRuntimeRevision: 1,
        config: {
          model: "first",
        },
      }),
      store.updateHarnessInstance({
        id: harness.id,
        expectedRuntimeRevision: 1,
        config: {
          model: "second",
        },
      }),
    ]);
    expect(writes.filter((write) => write.status === "fulfilled")).toHaveLength(1);
    const refused = writes.find((write) => write.status === "rejected");
    expect(refused).toMatchObject({
      status: "rejected",
      reason: {
        code: "conflict",
      },
    });
    expect(await store.getHarnessInstance(harness.id)).toMatchObject({
      runtimeRevision: 2,
    });
  });
  it("does not replace configuration underneath active work", async ({ storeFixture }) => {
    const { startRunFixture, store } = storeFixture;
    const fixture = await startRunFixture("harness-config-busy");
    await expect(
      store.updateHarnessInstance({
        id: fixture.harnessInstance.id,
        config: {
          models: {
            local: {
              contextWindow: 32768,
            },
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      retryable: true,
    });
    expect(await store.getHarnessInstance(fixture.harnessInstance.id)).toMatchObject({
      runtimeRevision: 1,
    });
  });
  it("turns a disabled profile's stale catalog off with it", async ({ storeFixture }) => {
    const { store } = storeFixture;
    await initializeDeployment(store);
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    const harness = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Native",
      stateKind: "isolated",
    });
    await store.recordHarnessCatalogs({
      catalogs: [
        HarnessInstanceCatalogSchema.parse({
          continuationIdentity: testContinuationIdentity,
          driverKind: "native",
          harnessInstanceId: harness.id,
          models: [
            {
              displayName: "GPT-5.6 Sol",
              isDefault: true,
              modelId: "gpt-5.6-sol",
              options: [],
              providerId: "openai",
            },
          ],
          status: "ready",
        }),
      ],
      environmentId,
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    expect(await store.getHarnessCatalog(environmentId, harness.id)).not.toBeNull();
    await store.updateHarnessInstance({
      enabled: false,
      id: harness.id,
    });
    expect(await store.getHarnessCatalog(environmentId, harness.id)).toBeNull();
  });
  it("refuses to turn an AI engine off while a Run is still bound to it", async ({
    storeFixture,
  }) => {
    const { startRunFixture, store } = storeFixture;
    const fixture = await startRunFixture("harness-disable-busy");
    await expect(
      store.updateHarnessInstance({
        enabled: false,
        id: fixture.harnessInstance.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      retryable: true,
    });
    // The refusal and the write are one transaction, so nothing is half-applied.
    expect(await store.getHarnessInstance(fixture.harnessInstance.id)).toMatchObject({
      enabled: true,
    });
    // A rename is not a withdrawal of the profile, so it is never refused.
    await expect(
      store.updateHarnessInstance({
        id: fixture.harnessInstance.id,
        name: "Native (busy)",
      }),
    ).resolves.toMatchObject({
      enabled: true,
      name: "Native (busy)",
    });
    await store.commitRunnerEvent({
      environmentId: fixture.environmentId,
      event: pendingEvent({
        bindingGeneration: fixture.bindingGeneration,
        data: {
          status: "completed",
        },
        environmentId: fixture.environmentId,
        ordinal: 1,
        runId: fixture.run.id,
        threadId: fixture.thread.id,
        type: "run.completed",
      }),
      runnerBootId: fixture.runnerBootId,
      runnerId: fixture.runnerId,
    });
    await expect(
      store.updateHarnessInstance({
        enabled: false,
        id: fixture.harnessInstance.id,
      }),
    ).resolves.toMatchObject({
      enabled: false,
    });
  });
  it("refuses to bind a Run to an AI engine that has been turned off", async ({ storeFixture }) => {
    const { createRunFixture, store, enqueueHumanTrigger } = storeFixture;
    const fixture = await createRunFixture("harness-disable-binding");
    await store.updateHarnessInstance({
      enabled: false,
      id: fixture.harnessInstance.id,
    });
    const turn = await enqueueHumanTrigger({
      content: [
        {
          text: "Start the work",
          type: "text",
        },
      ],
      idempotencyKey: "harness-disable-binding-turn",
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    await store.claimCommand(turn.command.id, "harness-disable-binding-dispatcher");
    // The other half of the fence: the profile has to still be enabled at the
    // instant the binding commits, not merely when the dispatcher looked.
    await expect(
      store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: fixture.harnessInstance.id,
        leaseTokenHash: "harness-disable-binding-lease",
        runnerBootId: "boot-harness-disable-binding",
        runnerId: fixture.runnerId,
        runId: turn.run.id,
        threadId: fixture.thread.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
  });
  it("serializes turning an AI engine off against a Run binding to it", async ({
    storeFixture,
  }) => {
    const { createRunFixture, enqueueHumanTrigger, database, store } = storeFixture;
    const fixture = await createRunFixture("harness-disable-race");
    // A Run already committed while the profile was enabled. The locks below
    // stand in for its binding transaction still finishing: environment first,
    // then profile, which is the same order lifecycle writes use.
    await enqueueHumanTrigger({
      content: [
        {
          text: "Start the work",
          type: "text",
        },
      ],
      idempotencyKey: "harness-disable-race-turn",
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    // Stands in for a dispatch that is mid-binding: the share lock
    // `acquireExecutionBinding` takes on the profile row before it commits.
    const binder = await database.startTransaction().execute();
    let binderOpen = true;
    try {
      await binder
        .selectFrom("executionEnvironments")
        .select("id")
        .where("id", "=", fixture.environmentId)
        .forShare()
        .execute();
      await binder
        .selectFrom("harnessInstances")
        .select("enabled")
        .where("id", "=", fixture.harnessInstance.id)
        .forShare()
        .execute();
      const disable = store.updateHarnessInstance({
        enabled: false,
        id: fixture.harnessInstance.id,
      });
      void disable.catch(() => undefined);
      // Prove lifecycle is waiting at the environment fence before releasing it.
      await expect
        .poll(async () => {
          const result = await sql<{
            waiting: number;
          }>`select count(*)::integer as waiting from pg_stat_activity
          where datname = current_database() and application_name = 'opensteer-integration-test'
          and wait_event_type = 'Lock' and query like '%from "execution_environments"%'`.execute(
            database,
          );
          return result.rows[0]!.waiting;
        })
        .toBe(1);
      binderOpen = false;
      await binder.commit().execute();
      await expect(disable).rejects.toMatchObject({
        code: "conflict",
        retryable: true,
      });
      expect(await store.getHarnessInstance(fixture.harnessInstance.id)).toMatchObject({
        enabled: true,
      });
    } finally {
      if (binderOpen) await binder.rollback().execute();
    }
  });
  it("admits one existing-CLI profile per driver on a work location", async ({ storeFixture }) => {
    const { store, database } = storeFixture;
    await initializeDeployment(store);
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    const otherEnvironmentId = await store.createEnvironment({
      kind: "local",
      name: "Desktop",
    });
    const ambient = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("codex"),
      environmentId,
      name: "Codex — Existing CLI",
      stateKind: "ambient",
    });
    // The second ambient profile is refused as a conflict the settings surface
    // can render, never as a raw unique-violation reaching the caller as a 500.
    await expect(
      store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("codex"),
        environmentId,
        name: "Codex — Existing CLI again",
        stateKind: "ambient",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    // Only the pairing is exclusive: another driver, another work location, and
    // an isolated profile of the same driver all remain admissible.
    await expect(
      store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("codex"),
        environmentId,
        name: "Codex — Private",
        stateKind: "isolated",
      }),
    ).resolves.toMatchObject({
      stateKind: "isolated",
    });
    await expect(
      store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("codex"),
        environmentId: otherEnvironmentId,
        name: "Codex — Existing CLI",
        stateKind: "ambient",
      }),
    ).resolves.toMatchObject({
      environmentId: otherEnvironmentId,
    });

    // The index is the authority, not the pre-check: a writer that bypasses the
    // store is refused by the database itself.
    await expect(
      sql`
        insert into harness_instances(
          id, environment_id, driver_kind, name, config, state_kind, source_id,
          runtime_revision, enabled, is_default
        )
        values (
          ${createId("harnessInstance")}, ${environmentId}, 'codex', 'Direct', '{}'::jsonb,
          'ambient', 'codex', 1, true, false
        )
      `.execute(database),
    ).rejects.toThrow(/harness_instances_one_ambient_per_driver/);

    // Removing the ambient profile frees its driver's slot on that work
    // location, which a tombstone that kept the slot would not.
    await store.removeHarnessInstance(environmentId, ambient.id);
    await expect(
      store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("codex"),
        environmentId,
        name: "Codex — Existing CLI",
        stateKind: "ambient",
      }),
    ).resolves.toMatchObject({
      stateKind: "ambient",
    });
  });
  it("gives every driver on a work location exactly one default account", async ({
    storeFixture,
  }) => {
    const { store } = storeFixture;
    await initializeDeployment(store);
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    const otherEnvironmentId = await store.createEnvironment({
      kind: "local",
      name: "Desktop",
    });
    async function defaults(ids: readonly HarnessInstanceId[]): Promise<boolean[]> {
      const found = await Promise.all(ids.map(async (id) => store.getHarnessInstance(id)));
      return found.map((harness) => harness?.isDefault ?? false);
    }
    async function codex(name: string, environment = environmentId) {
      return store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("codex"),
        environmentId: environment,
        name,
        stateKind: "isolated",
      });
    }
    const initiallyDisabled = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("codex"),
      enabled: false,
      environmentId,
      name: "Codex disabled",
      stateKind: "isolated",
    });
    expect(initiallyDisabled.isDefault).toBe(false);
    // The first enabled account of a pair is the only usable candidate there
    // is, so it takes the default; every later one arrives as an alternative.
    const first = await codex("Codex");
    const second = await codex("Codex 2");
    expect([first.isDefault, second.isDefault]).toEqual([true, false]);
    // The pair is (work location, driver): another driver and another work
    // location each get their own first default.
    await expect(
      store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("claude"),
        environmentId,
        name: "Claude Code",
        stateKind: "isolated",
      }),
    ).resolves.toMatchObject({
      isDefault: true,
    });
    await expect(codex("Codex elsewhere", otherEnvironmentId)).resolves.toMatchObject({
      isDefault: true,
    });

    // Turning off the default atomically promotes the oldest enabled survivor.
    await expect(
      store.updateHarnessInstance({
        enabled: false,
        id: first.id,
      }),
    ).resolves.toMatchObject({
      isDefault: false,
    });
    expect(await defaults([initiallyDisabled.id, first.id, second.id])).toEqual([
      false,
      false,
      true,
    ]);
    // With every account off there is no default. The first one enabled into
    // that empty pair claims it, while enabling later accounts leaves it put.
    await store.updateHarnessInstance({
      enabled: false,
      id: second.id,
    });
    expect(await defaults([initiallyDisabled.id, first.id, second.id])).toEqual([
      false,
      false,
      false,
    ]);
    await store.updateHarnessInstance({
      enabled: true,
      id: initiallyDisabled.id,
    });
    await store.updateHarnessInstance({
      enabled: true,
      id: first.id,
    });
    await store.updateHarnessInstance({
      enabled: true,
      id: second.id,
    });
    expect(await defaults([initiallyDisabled.id, first.id, second.id])).toEqual([
      true,
      false,
      false,
    ]);

    // Choosing a default moves it: the pair never holds two, which the partial
    // unique index enforces underneath this.
    expect(
      await store.setDefaultHarnessInstance({
        environmentId,
        harnessInstanceId: second.id,
      }),
    ).toMatchObject({
      id: second.id,
      isDefault: true,
    });
    expect(await defaults([first.id, second.id])).toEqual([false, true]);
    // Repeating the choice is the same choice.
    await expect(
      store.setDefaultHarnessInstance({
        environmentId,
        harnessInstanceId: second.id,
      }),
    ).resolves.toMatchObject({
      id: second.id,
      isDefault: true,
    });

    // A profile that is turned off can never be selected for a Run, so naming
    // it the default would record an answer nothing can use.
    await store.updateHarnessInstance({
      enabled: false,
      id: first.id,
    });
    await expect(
      store.setDefaultHarnessInstance({
        environmentId,
        harnessInstanceId: first.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    // A profile of another work location is not this one's to name.
    await expect(
      store.setDefaultHarnessInstance({
        environmentId: otherEnvironmentId,
        harnessInstanceId: second.id,
      }),
    ).rejects.toMatchObject({
      code: "not_found",
    });

    // Retiring the default hands it to the oldest live profile of the pair
    // rather than leaving the driver without one.
    await store.updateHarnessInstance({
      enabled: true,
      id: first.id,
    });
    const third = await codex("Codex 3");
    await store.removeHarnessInstance(environmentId, second.id);
    expect(await defaults([initiallyDisabled.id, first.id, second.id, third.id])).toEqual([
      true,
      false,
      false,
      false,
    ]);
    // A removed profile is nobody's default, and cannot be made one.
    await expect(
      store.setDefaultHarnessInstance({
        environmentId,
        harnessInstanceId: second.id,
      }),
    ).rejects.toMatchObject({
      code: "not_found",
    });

    // Removing the last profile of a pair leaves nothing to promote.
    await store.removeHarnessInstance(environmentId, initiallyDisabled.id);
    expect(await defaults([first.id, third.id])).toEqual([true, false]);
    await store.removeHarnessInstance(environmentId, first.id);
    expect(await defaults([third.id])).toEqual([true]);
    await store.removeHarnessInstance(environmentId, third.id);
    expect(
      (
        await store.listHarnessInstances({
          environmentIds: [environmentId],
        })
      ).filter((harness) => harness.driverKind === "codex"),
    ).toEqual([]);
  });
  it("serializes concurrent enables so exactly one account claims an empty default", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    await initializeDeployment(store);
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    const profiles = await Promise.all(
      ["Codex A", "Codex B"].map((name) =>
        store.createHarnessInstance({
          config: {},
          driverKind: HarnessIdSchema.parse("codex"),
          enabled: false,
          environmentId,
          name,
          stateKind: "isolated",
        }),
      ),
    );
    expect(profiles.map(({ isDefault }) => isDefault)).toEqual([false, false]);
    const blocker = await database.startTransaction().execute();
    let blockerOpen = true;
    try {
      await blocker
        .selectFrom("executionEnvironments")
        .select("id")
        .where("id", "=", environmentId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const enables = profiles.map(({ id }) =>
        store.updateHarnessInstance({
          enabled: true,
          id,
        }),
      );
      const settled = Promise.allSettled(enables);
      await expect(
        Promise.race([
          settled.then(() => "settled" as const),
          new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 250)),
        ]),
      ).resolves.toBe("blocked");
      blockerOpen = false;
      await blocker.commit().execute();
      await expect(settled).resolves.toEqual([
        expect.objectContaining({
          status: "fulfilled",
        }),
        expect.objectContaining({
          status: "fulfilled",
        }),
      ]);
      const stored = await Promise.all(profiles.map(({ id }) => store.getHarnessInstance(id)));
      expect(stored.filter((profile) => profile?.isDefault)).toHaveLength(1);
      expect(stored.every((profile) => profile?.enabled)).toBe(true);
    } finally {
      if (blockerOpen) await blocker.rollback().execute();
    }
  });
  it("returns the same profile when a create is retried under one idempotency key", async ({
    storeFixture,
  }) => {
    const { store, createRunFixture } = storeFixture;
    const { userId } = await createRunFixture("profile-idempotency");
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    const input = {
      config: {},
      driverKind: HarnessIdSchema.parse("codex"),
      environmentId,
      idempotency: {
        key: "harness-create-retry",
        requestedBy: userId,
      },
      name: "Codex",
      stateKind: "isolated" as const,
    };
    const first = await store.createHarnessInstance(input);
    // A retried click is the same intent, so it resolves to the row the first
    // attempt produced instead of leaving a second profile behind.
    expect(await store.createHarnessInstance(input)).toEqual(first);
    expect(
      await store.listHarnessInstances({
        environmentIds: [environmentId],
      }),
    ).toHaveLength(1);

    // Reusing one key for a different request is a mistake, not a retry.
    await expect(
      store.createHarnessInstance({
        ...input,
        name: "Codex Work",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });

    // A separate intent creates another profile for the same personal owner.
    const other = await store.createHarnessInstance({
      ...input,
      idempotency: {
        key: "harness-create-separate",
        requestedBy: userId,
      },
    });
    expect(other.id).not.toBe(first.id);

    // Reconciles and seeding create profiles with no requester at all, and are
    // untouched by any of this.
    await expect(
      store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("native"),
        environmentId,
        name: "Native",
        stateKind: "isolated",
      }),
    ).resolves.toMatchObject({
      environmentId,
    });
    expect(
      await store.listHarnessInstances({
        environmentIds: [environmentId],
      }),
    ).toHaveLength(3);
  });
  it("caps a work location's AI engines at what one reconcile can carry", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    await initializeDeployment(store);
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    const filler = Array.from(
      {
        length: maxHarnessInstancesPerEnvironment - 1,
      },
      (_, index) => ({
        config: sql<never>`'{}'::jsonb`,
        driverKind: HarnessIdSchema.parse("native"),
        enabled: true,
        environmentId,
        id: createId("harnessInstance"),
        isDefault: false,
        name: `Native ${index}`,
        runtimeRevision: 1,
        sourceId: "native",
        stateKind: "isolated" as const,
      }),
    );
    await database.insertInto("harnessInstances").values(filler).execute();
    // One below the cap the profile set still fits in a reconcile message.
    const last = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Native at the cap",
      stateKind: "isolated",
    });
    await expect(
      store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("native"),
        environmentId,
        name: "One too many",
        stateKind: "isolated",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    // Another work location has its own allowance.
    const otherEnvironmentId = await store.createEnvironment({
      kind: "local",
      name: "Desktop",
    });
    await expect(
      store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("native"),
        environmentId: otherEnvironmentId,
        name: "Native elsewhere",
        stateKind: "isolated",
      }),
    ).resolves.toMatchObject({
      environmentId: otherEnvironmentId,
    });
    // A tombstone never rides the wire, so removing one frees a slot.
    await store.removeHarnessInstance(environmentId, last.id);
    await expect(
      store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("native"),
        environmentId,
        name: "Native again",
        stateKind: "isolated",
      }),
    ).resolves.toMatchObject({
      environmentId,
    });
    expect(
      await store.listHarnessInstances({
        environmentIds: [environmentId],
        limit: 1_000,
      }),
    ).toHaveLength(maxHarnessInstancesPerEnvironment);
  });
  it("serializes concurrent profile creation at the wire cap", async ({ storeFixture }) => {
    const { store, database } = storeFixture;
    await initializeDeployment(store);
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    await database
      .insertInto("harnessInstances")
      .values(
        Array.from(
          {
            length: maxHarnessInstancesPerEnvironment - 1,
          },
          (_, index) => ({
            config: sql<never>`'{}'::jsonb`,
            driverKind: HarnessIdSchema.parse("native"),
            enabled: true,
            environmentId,
            id: createId("harnessInstance"),
            isDefault: false,
            name: `Native ${index}`,
            runtimeRevision: 1,
            sourceId: "native",
            stateKind: "isolated" as const,
          }),
        ),
      )
      .execute();

    // Hold the exact parent row profile creation uses as its per-environment
    // fence, then release two competing writers together. One may fill slot
    // 100; the other must count again after it and receive the product conflict.
    const blocker = await database.startTransaction().execute();
    let blockerOpen = true;
    try {
      await blocker
        .selectFrom("executionEnvironments")
        .select("id")
        .where("id", "=", environmentId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const creates = ["First contender", "Second contender"].map((name) =>
        store.createHarnessInstance({
          config: {},
          driverKind: HarnessIdSchema.parse("native"),
          environmentId,
          name,
          stateKind: "isolated",
        }),
      );
      const settled = Promise.allSettled(creates);
      await expect(
        Promise.race([
          settled.then(() => "settled" as const),
          new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 250)),
        ]),
      ).resolves.toBe("blocked");
      blockerOpen = false;
      await blocker.commit().execute();
      const results = await settled;
      expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      const rejected = results.find(({ status }) => status === "rejected");
      expect(rejected).toMatchObject({
        reason: {
          code: "conflict",
        },
        status: "rejected",
      });
      expect(
        await store.listHarnessInstances({
          environmentIds: [environmentId],
          limit: 1_000,
        }),
      ).toHaveLength(maxHarnessInstancesPerEnvironment);
    } finally {
      if (blockerOpen) await blocker.rollback().execute();
    }
  });
  it("refuses to rewrite a harness profile's identity behind the store", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    await initializeDeployment(store);
    const environmentId = await store.createEnvironment({
      kind: "local",
      name: "Laptop",
    });
    const otherEnvironmentId = await store.createEnvironment({
      kind: "local",
      name: "Desktop",
    });
    const harness = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("codex"),
      environmentId,
      name: "Codex",
      stateKind: "isolated",
    });
    await expect(
      database
        .updateTable("harnessInstances")
        .set({
          environmentId: otherEnvironmentId,
        })
        .where("id", "=", harness.id)
        .execute(),
    ).rejects.toThrow(/environment, driver, and state kind are immutable/);
    await expect(
      database
        .updateTable("harnessInstances")
        .set({
          driverKind: HarnessIdSchema.parse("claude"),
        })
        .where("id", "=", harness.id)
        .execute(),
    ).rejects.toThrow(/environment, driver, and state kind are immutable/);
    await expect(
      database
        .updateTable("harnessInstances")
        .set({
          stateKind: "ambient",
        })
        .where("id", "=", harness.id)
        .execute(),
    ).rejects.toThrow(/environment, driver, and state kind are immutable/);
    await expect(
      database
        .updateTable("harnessInstances")
        .set({
          runtimeRevision: 2,
        })
        .where("id", "=", harness.id)
        .execute(),
    ).resolves.toBeDefined();
    await expect(
      database
        .updateTable("harnessInstances")
        .set({
          runtimeRevision: 1,
        })
        .where("id", "=", harness.id)
        .execute(),
    ).rejects.toThrow(/runtime revision cannot decrease/);
    await store.removeHarnessInstance(environmentId, harness.id);
    await expect(
      database
        .updateTable("harnessInstances")
        .set({
          removedAt: null,
        })
        .where("id", "=", harness.id)
        .execute(),
    ).rejects.toThrow(/removed harness instance cannot be restored/);
  });
  it("removes a retired harness profile without losing the Threads it ran", async ({
    storeFixture,
  }) => {
    const { createRunFixture, enqueueHumanTrigger, store, database } = storeFixture;
    const fixture = await createRunFixture("harness-removal-lifecycle");
    await enqueueHumanTrigger({
      content: [
        {
          text: "Run once on this engine",
          type: "text",
        },
      ],
      idempotencyKey: "harness-removal-run",
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });

    // A Thread that is still open keeps its engine: removal would strand work
    // that can still be resumed.
    await expect(
      store.removeHarnessInstance(fixture.environmentId, fixture.harnessInstance.id),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(store.getHarnessInstance(fixture.harnessInstance.id)).resolves.toMatchObject({
      enabled: true,
      removedAt: null,
    });
    await database
      .updateTable("threads")
      .set({
        status: "archived",
        updatedAt: new Date(),
      })
      .where("id", "=", fixture.thread.id)
      .execute();
    const removed = await store.removeHarnessInstance(
      fixture.environmentId,
      fixture.harnessInstance.id,
    );
    expect(removed.removedAt).toBeInstanceOf(Date);
    expect(removed.enabled).toBe(false);
    expect(
      await store.listHarnessInstances({
        environmentIds: [fixture.environmentId],
      }),
    ).toEqual([]);
    expect(await store.listHarnessCatalogs([fixture.environmentId])).toEqual([]);

    // The archive still names the engine that ran it, and the Run history it
    // points at is still readable.
    const archived = await store.getThreadForOwner(fixture.thread.id, fixture.userId);
    expect(archived).toMatchObject({
      harnessInstanceId: fixture.harnessInstance.id,
      status: "archived",
    });

    // A repeated removal is the retry of a Runner cleanup that never happened,
    // so it settles on the same tombstone rather than failing.
    const repeated = await store.removeHarnessInstance(
      fixture.environmentId,
      fixture.harnessInstance.id,
    );
    expect(repeated.removedAt?.getTime()).toBe(removed.removedAt?.getTime());

    // A tombstone is refused by name, by the wrong work location, and by every
    // path that would put new work on it.
    const otherEnvironmentId = await store.createEnvironment({
      kind: "local",
      name: "Elsewhere",
    });
    await expect(
      store.removeHarnessInstance(otherEnvironmentId, fixture.harnessInstance.id),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      store.updateHarnessInstance({
        enabled: true,
        id: fixture.harnessInstance.id,
      }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      store.createThread({
        createdBy: fixture.userId,
        environmentId: fixture.environmentId,
        harnessInstanceId: fixture.harnessInstance.id,
        idempotencyKey: "thread-after-harness-removal",
        modelSelection: testModelSelection,
        title: "After removal",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
  });
  it("defaults access to full, inherits it for children, and snapshots it per Run", async ({
    storeFixture,
  }) => {
    const { createRunFixture, enqueueHumanTrigger, store, database } = storeFixture;
    const fixture = await createRunFixture("access-mode");
    expect(fixture.thread.accessMode).toBe("full-access");
    const beforeUpdate = await enqueueHumanTrigger({
      content: [
        {
          text: "Run with the original mode",
          type: "text",
        },
      ],
      idempotencyKey: "access-mode-before-update",
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    expect(beforeUpdate.run.accessMode).toBe("full-access");
    const updated = await store.updateThreadAccessMode({
      accessMode: "auto",
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    expect(updated.thread.accessMode).toBe("auto");
    expect(
      await database
        .selectFrom("clientChanges")
        .select([
          "entityKind",
          "operation",
          sql<string>`payload->'thread'->>'accessMode'`.as("accessMode"),
        ])
        .where("scopeKey", "=", `thread:${fixture.thread.id}`)
        .where("sequence", "=", updated.asOfSequence)
        .where("entityKind", "=", "thread")
        .execute(),
    ).toEqual([{ entityKind: "thread", operation: "upsert", accessMode: "auto" }]);
    await store.claimCommand(beforeUpdate.command.id, "access-mode-dispatcher");
    await store.failCommand(beforeUpdate.command.id, "Complete the original access snapshot");
    const afterUpdate = await enqueueHumanTrigger({
      content: [
        {
          text: "Run with the updated mode",
          type: "text",
        },
      ],
      idempotencyKey: "access-mode-after-update",
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    expect(afterUpdate.run.accessMode).toBe("auto");
    expect(beforeUpdate.run.accessMode).toBe("full-access");
    const child = await store.createThread({
      createdBy: fixture.userId,
      environmentId: fixture.environmentId,
      harnessInstanceId: fixture.harnessInstance.id,
      idempotencyKey: "access-mode-child",
      modelSelection: testModelSelection,
      parentThreadId: fixture.thread.id,
      title: "Inherited access",
    });
    expect(child.thread.accessMode).toBe("auto");
    const { sequence: beforeNoChange } = await database
      .selectFrom("clientSyncState")
      .select("sequence")
      .executeTakeFirstOrThrow();
    const noChange = await store.updateThreadAccessMode({
      accessMode: "auto",
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    expect(noChange.asOfSequence).toBe(beforeNoChange);
  });
  it("creates one stable Deployment identity and rejects incidental authority changes", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const hostInstanceId = createId("hostInstance");
    const first = await store.ensureDeployment({
      canonicalOrigin: "https://host.example",
      hostInstanceId,
      deploymentShape: { kind: "personal" },
    });
    const restarted = await store.ensureDeployment({
      canonicalOrigin: "https://host.example",
      hostInstanceId,
      deploymentShape: { kind: "personal" },
    });
    expect(restarted).toEqual(first);
    expect(first).toMatchObject({
      activeHostInstanceId: hostInstanceId,
      canonicalOrigin: "https://host.example",
      lifecycle: "active",
    });
    await expect(
      store.ensureDeployment({
        canonicalOrigin: "https://changed.example",
        hostInstanceId,
        deploymentShape: { kind: "personal" },
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      store.ensureDeployment({
        canonicalOrigin: "https://host.example",
        hostInstanceId: createId("hostInstance"),
        deploymentShape: { kind: "personal" },
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    const firstLease = await acquireDeploymentAuthorityLease(database);
    try {
      await expect(acquireDeploymentAuthorityLease(database)).rejects.toMatchObject({
        code: "conflict",
      });
    } finally {
      await firstLease.close();
    }
    const replacementLease = await acquireDeploymentAuthorityLease(database);
    await replacementLease.close();
  });
  it("reports a lost authority session instead of silently running unfenced", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const lease = await acquireDeploymentAuthorityLease(database);
    const terminated = await sql<{ terminated: boolean }>`
      select pg_terminate_backend(pid) as terminated from pg_locks
      where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())
        and objid::bigint = hashtextextended('opensteer-deployment-authority', 0) & 4294967295
    `.execute(database);
    expect(terminated.rows).toEqual([{ terminated: true }]);
    await expect(
      Promise.race([
        lease.lost,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("The lease never reported its lost session")), 5_000),
        ),
      ]),
    ).resolves.toBeInstanceOf(Error);
    await lease.close();
    // PostgreSQL releases a terminated backend's locks as that backend exits, which can be after
    // this side has seen its session end: wait for the lock itself to be gone, then take it.
    await vi.waitFor(
      async () => {
        const held = await sql<{ held: boolean }>`
          select exists (
            select 1 from pg_locks
            where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())
              and objid::bigint = hashtextextended('opensteer-deployment-authority', 0) & 4294967295
          ) as held
        `.execute(database);
        expect(held.rows).toEqual([{ held: false }]);
      },
      { interval: 10, timeout: 5_000 },
    );
    const replacementLease = await acquireDeploymentAuthorityLease(database);
    await replacementLease.close();
  });
  it("creates and pins a control-plane-provisioned Deployment identity", async ({
    storeFixture,
  }) => {
    const { store } = storeFixture;
    const deploymentId = createId("deployment");
    const hostInstanceId = createId("hostInstance");
    const provisioned = await store.ensureDeployment({
      canonicalOrigin: "https://managed.example",
      deploymentId,
      hostInstanceId,
      deploymentShape: { kind: "personal" },
    });
    expect(provisioned).toMatchObject({
      activeHostInstanceId: hostInstanceId,
      canonicalOrigin: "https://managed.example",
      id: deploymentId,
    });
    await expect(
      store.ensureDeployment({
        canonicalOrigin: "https://managed.example",
        deploymentId: createId("deployment"),
        hostInstanceId,
        deploymentShape: { kind: "personal" },
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("persists immutable Trigger revisions and executes each durable occurrence once", async ({
    storeFixture,
  }) => {
    const { createRunFixture, triggers, store } = storeFixture;
    const fixture = await createRunFixture("trigger-lifecycle");
    const scheduledAt = new Date(Date.now() - 1_000).toISOString();
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.thread.id,
      createdBy: fixture.userId,
      idempotencyKey: "trigger-lifecycle-create",
      name: "Daily work",
      script: {
        interpreter: null,
        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: {
          at: scheduledAt,
          kind: "at",
          payload: {
            n: 1,
          },
        },
      },
    });
    const duplicate = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.thread.id,
      createdBy: fixture.userId,
      idempotencyKey: "trigger-lifecycle-create",
      name: "Daily work",
      script: {
        interpreter: null,
        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: {
          at: scheduledAt,
          kind: "at",
          payload: {
            n: 1,
          },
        },
      },
    });
    expect(duplicate.wasDuplicate).toBe(true);
    expect(duplicate.trigger.id).toBe(created.trigger.id);
    const due = (await triggers.claimDueSchedules(new Date())).occurrences;
    expect(due).toHaveLength(1);
    const occurrence = due[0];
    if (!occurrence) throw new Error("Expected scheduled Trigger occurrence");
    expect(occurrence.event).toMatchObject({
      payload: {
        n: 1,
      },
      source: {
        kind: "schedule",
      },
      trigger: {
        revisionId: created.revision.id,
      },
    });
    expect((await triggers.claimDueSchedules(new Date())).occurrences).toHaveLength(0);
    const claimed = await store.claimCommand(occurrence.commandId, "test-trigger-dispatcher");
    expect(claimed?.command.type).toBe("trigger.execute");
    const started = await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId: "boot-trigger-lifecycle",
      runnerId: fixture.runnerId,
    });
    expect(started.context.agentHome.computerId).toBe(fixture.runnerId);
    expect(started.context.revision.id).toBe(created.revision.id);
    await expect(
      triggers.assertActiveExecutionBinding({
        environmentId: fixture.environmentId,
        executionGeneration: started.executionGeneration,
        occurrenceId: occurrence.id,
        requestedBy: fixture.userId,
        runnerBootId: "boot-trigger-lifecycle",
        runnerId: fixture.runnerId,
        threadId: fixture.thread.id,
      }),
    ).resolves.toBeUndefined();
    await expect(
      triggers.markActiveUnknownForRevokedRunner({
        runnerBootId: "other-boot",
        runnerId: fixture.runnerId,
      }),
    ).resolves.toBe(0);
    const completed = await triggers.completeExecution({
      executionGeneration: started.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: occurrence.id,
        result: {
          n: 1,
        },
        status: "succeeded",
        stderr: "",
        stdout: "done\n",
      },
      runnerBootId: "boot-trigger-lifecycle",
      runnerId: fixture.runnerId,
    });
    expect(completed).toMatchObject({
      result: {
        n: 1,
      },
      status: "succeeded",
      stdout: "done\n",
    });
    await expect(
      triggers.assertActiveExecutionBinding({
        environmentId: fixture.environmentId,
        executionGeneration: started.executionGeneration,
        occurrenceId: occurrence.id,
        requestedBy: fixture.userId,
        runnerBootId: "boot-trigger-lifecycle",
        runnerId: fixture.runnerId,
        threadId: fixture.thread.id,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });
  it("deduplicates webhook deliveries before creating Runner commands", async ({
    storeFixture,
  }) => {
    const { createRunFixture, triggers } = storeFixture;
    const fixture = await createRunFixture("trigger-webhook");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.thread.id,
      createdBy: fixture.userId,
      idempotencyKey: "trigger-webhook-create",
      name: "Git provider",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "webhook",
      },
      webhookRouteKey: "wh_12345678901234567890123456789012",
    });
    const firstBody = Buffer.from('{"ref":"main","seq":1}', "utf8");
    const secondBody = Buffer.from('{"ref":"main","seq":2}', "utf8");
    const first = await triggers.enqueueWebhook({
      headers: {
        "x-github-event": "push",
        "x-hub-signature-256": "sha256=first",
      },
      method: "POST",
      path: "/hooks/v1",
      query: { seq: "1" },
      rawBody: firstBody,
      routeKey: created.trigger.webhookRouteKey ?? "",
    });
    const second = await triggers.enqueueWebhook({
      headers: {
        "x-github-event": "push",
        "x-hub-signature-256": "sha256=second",
      },
      method: "POST",
      path: "/hooks/v1",
      query: { seq: "2" },
      rawBody: secondBody,
      routeKey: created.trigger.webhookRouteKey ?? "",
    });
    // Y11: Every webhook request queues in order (no deliveryId deduplication).
    expect(first.wasDuplicate).toBe(false);
    expect(second.wasDuplicate).toBe(false);
    expect(second.occurrence.id).not.toBe(first.occurrence.id);
    // Raw body bytes are preserved for dispatch (Y2 / Y15).
    const dispatchCtx = await triggers.loadDispatchContext(first.occurrence.commandId);
    expect(dispatchCtx.webhookBody?.equals(firstBody)).toBe(true);
  });
  it("caps the pending webhook backlog at 100 in order before refusing with resource_exhausted (Y11)", async ({
    storeFixture,
  }) => {
    const { createRunFixture, triggers } = storeFixture;
    const fixture = await createRunFixture("trigger-backlog");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.thread.id,
      createdBy: fixture.userId,
      idempotencyKey: "trigger-backlog-create",
      name: "Busy webhook",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "webhook",
      },
      webhookRouteKey: "wh_backlog0123456789012345678901234",
    });
    const routeKey = created.trigger.webhookRouteKey ?? "";
    for (let index = 0; index < MAX_PENDING_TRIGGER_OCCURRENCES; index += 1) {
      const admitted = await triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        rawBody: Buffer.from(JSON.stringify({ index }), "utf8"),
        routeKey,
      });
      expect(admitted.wasDuplicate).toBe(false);
    }
    await expect(
      triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        rawBody: Buffer.from("over-cap", "utf8"),
        routeKey,
      }),
    ).rejects.toMatchObject({
      code: "resource_exhausted",
      details: {
        pendingLimit: MAX_PENDING_TRIGGER_OCCURRENCES,
      },
    });
    await expect(
      triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: created.trigger.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
  });
  it("collapses queued schedule ticks while letting a running Occurrence overlap the next one", async ({
    storeFixture,
  }) => {
    const { createRunFixture, triggers, store } = storeFixture;
    const fixture = await createRunFixture("trigger-collapse");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.thread.id,
      createdBy: fixture.userId,
      idempotencyKey: "trigger-collapse-create",
      name: "Every minute",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: {
          expression: "* * * * *",
          kind: "cron",
          timezone: "UTC",
        },
      },
    });
    const firstTick = (await triggers.claimDueSchedules(new Date(Date.now() + 120_000)))
      .occurrences;
    expect(firstTick).toHaveLength(1);
    const queued = firstTick[0];
    if (!queued) throw new Error("Expected a scheduled Trigger occurrence");
    const afterFirst = await triggers.getForOwner(
      created.trigger.id,
      fixture.userId,
      25,
      personTaskReader,
    );
    const firstNextFireAt = afterFirst?.trigger.nextFireAt ?? null;
    expect(firstNextFireAt).not.toBeNull();

    // The queued tick still says everything a newer tick would, so the clock
    // advances without stacking a second pending Occurrence behind it.
    expect((await triggers.claimDueSchedules(new Date(Date.now() + 240_000))).occurrences).toEqual(
      [],
    );
    const afterCollapse = await triggers.getForOwner(
      created.trigger.id,
      fixture.userId,
      25,
      personTaskReader,
    );
    expect(Date.parse(afterCollapse?.trigger.nextFireAt ?? "")).toBeGreaterThan(
      Date.parse(firstNextFireAt ?? ""),
    );
    expect(afterCollapse?.occurrences).toHaveLength(1);
    await store.claimCommand(queued.commandId, "trigger-collapse-dispatcher");
    await triggers.startExecution({
      commandId: queued.commandId,
      runnerBootId: "boot-trigger-collapse",
      runnerId: fixture.runnerId,
    });
    const overlapping = (await triggers.claimDueSchedules(new Date(Date.now() + 360_000)))
      .occurrences;
    expect(overlapping).toHaveLength(1);
    expect(overlapping[0]?.id).not.toBe(queued.id);
  });
  it("sends an Occurrence again that a stopped Host had claimed but not started", async ({
    storeFixture,
  }) => {
    const { createRunFixture, triggers, database, store } = storeFixture;
    const fixture = await createRunFixture("trigger-host-stop");
    for (const name of ["claimed", "started"])
      await triggers.create({
        actorThreadId: null,
        anchorThreadId: fixture.thread.id,
        createdBy: fixture.userId,
        idempotencyKey: `trigger-host-stop-${name}`,
        name,
        script: { interpreter: null, text: "console.log('ok')" },
        source: {
          kind: "schedule",
          schedule: { expression: "* * * * *", kind: "cron", timezone: "UTC" },
        },
      });
    const due = await triggers.claimDueSchedules(new Date(Date.now() + 120_000));
    const [claimed, started] = due.occurrences;
    if (!claimed || !started) throw new Error("Expected two scheduled Occurrences");
    for (const { commandId } of [claimed, started]) await store.claimCommand(commandId, "stopped");
    await triggers.startExecution({
      commandId: started.commandId,
      runnerBootId: "boot-trigger-host-stop",
      runnerId: fixture.runnerId,
    });

    await store.recoverCommandsAfterHostRestart();

    const status = async (id: typeof claimed.commandId) =>
      (
        await database
          .selectFrom("commands")
          .select("status")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).status;
    // Without this its automation never fires again: every later tick waits behind this one.
    expect(await status(claimed.commandId)).toBe("pending");
    expect(await store.claimCommand(claimed.commandId, "next")).not.toBeNull();
    // The Runner may be running this one. Its attach settles it.
    expect(await status(started.commandId)).toBe("dispatched");
  });
  it("cancels pending Occurrences without disturbing work a Runner already claimed", async ({
    storeFixture,
  }) => {
    const { createRunFixture, triggers, database, store } = storeFixture;
    const fixture = await createRunFixture("trigger-cancel");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.thread.id,
      createdBy: fixture.userId,
      idempotencyKey: "trigger-cancel-create",
      name: "Cancelable webhook",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "webhook",
      },
      webhookRouteKey: "wh_cancel01234567890123456789012345",
    });
    const routeKey = created.trigger.webhookRouteKey ?? "";
    const delivered = [];
    for (const deliveryId of ["cancel-1", "cancel-2", "cancel-3"]) {
      delivered.push(
        (
          await triggers.enqueueWebhook({
            headers: {},
            method: "POST",
            payload: {
              deliveryId,
            },
            routeKey,
          })
        ).occurrence,
      );
    }
    const [single, claimedByRunner, remaining] = delivered;
    if (!single || !claimedByRunner || !remaining) throw new Error("Expected three Occurrences");
    await expect(
      triggers.cancelPendingOccurrences(fixture.userId, {
        actorThreadId: null,
        occurrenceId: single.id,
        triggerId: created.trigger.id,
      }),
    ).resolves.toEqual({
      canceledOccurrenceIds: [single.id],
    });
    await expect(
      database
        .selectFrom("triggerOccurrences")
        .select(["completedAt", "status"])
        .where("id", "=", single.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      status: "canceled",
    });
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", single.commandId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      status: "failed",
    });
    await expect(
      store.claimCommand(single.commandId, "trigger-cancel-dispatcher"),
    ).resolves.toBeNull();

    // A Command already claimed belongs to the Runner: cancelling must leave it
    // alone and report only the Occurrences it actually took.
    expect(
      await store.claimCommand(claimedByRunner.commandId, "trigger-cancel-dispatcher"),
    ).not.toBeNull();
    await triggers.startExecution({
      commandId: claimedByRunner.commandId,
      runnerBootId: "boot-trigger-cancel",
      runnerId: fixture.runnerId,
    });
    await expect(
      triggers.cancelPendingOccurrences(fixture.userId, {
        actorThreadId: null,
        triggerId: created.trigger.id,
      }),
    ).resolves.toEqual({
      canceledOccurrenceIds: [remaining.id],
    });
    await expect(
      database
        .selectFrom("triggerOccurrences")
        .select("status")
        .where("id", "=", claimedByRunner.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      status: "running",
    });
    await expect(
      triggers.cancelPendingOccurrences(fixture.userId, {
        actorThreadId: null,
        triggerId: created.trigger.id,
      }),
    ).resolves.toEqual({
      canceledOccurrenceIds: [],
    });
    await expect(
      triggers.cancelPendingOccurrences(await store.createUser("Cancel stranger"), {
        actorThreadId: null,
        triggerId: created.trigger.id,
      }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
  });
  it("re-arms a Trigger only when its source changes", async ({ storeFixture }) => {
    const { createRunFixture, triggers } = storeFixture;
    const fixture = await createRunFixture("trigger-rearm");
    const firesAt = new Date(Date.now() + 3_600_000).toISOString();
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.thread.id,
      createdBy: fixture.userId,
      idempotencyKey: "trigger-rearm-create",
      name: "One shot",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: {
          at: firesAt,
          kind: "at",
        },
      },
    });
    expect(created.trigger.nextFireAt).toBe(new Date(firesAt).toISOString());
    const renamed = await triggers.update({
      actorThreadId: null,
      expectedRevisionId: created.revision.id,
      name: "One shot, renamed",
      ownerId: fixture.userId,
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      triggerId: created.trigger.id,
    });
    expect(renamed.trigger.nextFireAt).toBe(created.trigger.nextFireAt);

    // A source that names an instant already past stays past. Re-arming it here
    // is what used to make one-shot Triggers fire again on every edit.
    const elapsed = await triggers.update({
      actorThreadId: null,
      expectedRevisionId: renamed.revision.id,
      ownerId: fixture.userId,
      source: {
        kind: "schedule",
        schedule: {
          at: new Date(Date.now() - 1_000).toISOString(),
          kind: "at",
        },
      },
      triggerId: created.trigger.id,
    });
    expect(elapsed.trigger.nextFireAt).toBeNull();
    expect((await triggers.claimDueSchedules(new Date())).occurrences).toEqual([]);
    const rescheduled = await triggers.update({
      actorThreadId: null,
      expectedRevisionId: elapsed.revision.id,
      ownerId: fixture.userId,
      source: {
        kind: "schedule",
        schedule: {
          expression: "0 * * * *",
          kind: "cron",
          timezone: "UTC",
        },
      },
      triggerId: created.trigger.id,
    });
    expect(Date.parse(rescheduled.trigger.nextFireAt ?? "")).toBeGreaterThan(Date.now());
  });
  it("pauses a due Trigger whose execution authority is momentarily unavailable", async ({
    storeFixture,
  }) => {
    const { createRunFixture, triggers, database } = storeFixture;
    const fixture = await createRunFixture("trigger-authority-pause");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.thread.id,
      createdBy: fixture.userId,
      idempotencyKey: "trigger-authority-pause-create",
      name: "Hourly report",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: {
          expression: "* * * * *",
          kind: "cron",
          timezone: "UTC",
        },
      },
    });
    await database
      .updateTable("runners")
      .set({
        revokedAt: new Date(),
      })
      .where("id", "=", fixture.runnerId)
      .execute();
    expect((await triggers.claimDueSchedules(new Date(Date.now() + 120_000))).occurrences).toEqual(
      [],
    );
    const paused = await triggers.getForOwner(
      created.trigger.id,
      fixture.userId,
      25,
      personTaskReader,
    );
    expect(paused?.trigger).toMatchObject({
      nextFireAt: null,
      status: "paused",
    });
    expect(paused?.occurrences).toEqual([]);
    await database
      .updateTable("runners")
      .set({
        revokedAt: null,
      })
      .where("id", "=", fixture.runnerId)
      .execute();
    const resumed = await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "active",
      triggerId: created.trigger.id,
    });
    expect(Date.parse(resumed.nextFireAt ?? "")).toBeGreaterThan(Date.now());
    expect(
      (await triggers.claimDueSchedules(new Date(Date.now() + 120_000))).occurrences,
    ).toHaveLength(1);
  });
  it("bounds the Trigger control path per Occurrence and charges an exact retry once", async ({
    storeFixture,
  }) => {
    const { createRunFixture, triggers, store, database } = storeFixture;
    const fixture = await createRunFixture("trigger-admission");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.thread.id,
      createdBy: fixture.userId,
      idempotencyKey: "trigger-admission-create",
      name: "Control caller",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "webhook",
      },
      webhookRouteKey: "wh_admission012345678901234567890123",
    });
    const { occurrence } = await triggers.enqueueWebhook({
      headers: {},
      method: "POST",
      payload: null,
      routeKey: created.trigger.webhookRouteKey ?? "",
    });
    await store.claimCommand(occurrence.commandId, "trigger-admission-dispatcher");
    const execution = await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId: "boot-trigger-admission",
      runnerId: fixture.runnerId,
    });
    const triggerBinding = {
      environmentId: fixture.environmentId,
      executionGeneration: execution.executionGeneration,
      requestedBy: fixture.userId,
      runnerBootId: "boot-trigger-admission",
      runnerId: fixture.runnerId,
      threadId: fixture.thread.id,
    };
    const exactInput = {
      ...triggerBinding,
      action: "trigger.write" as const,
      occurrenceId: occurrence.id,
      requestFingerprint: createHash("sha256").update("exact-trigger-write").digest("hex"),
      requestId: randomUUID(),
    };
    const retries = await Promise.all(
      Array.from(
        {
          length: 4,
        },
        async () => admitTriggerControlRequest(database, exactInput),
      ),
    );
    expect(retries.filter(({ wasDuplicate }) => !wasDuplicate)).toHaveLength(1);
    expect(retries.filter(({ wasDuplicate }) => wasDuplicate)).toHaveLength(3);
    await expect(
      admitTriggerControlRequest(database, {
        ...exactInput,
        requestFingerprint: createHash("sha256").update("changed-trigger-write").digest("hex"),
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    const remaining = 40;
    await Promise.all(
      Array.from(
        {
          length: remaining,
        },
        async (_, index) =>
          admitTriggerControlRequest(database, {
            ...triggerBinding,
            action: "trigger.write",
            occurrenceId: occurrence.id,
            requestFingerprint: createHash("sha256").update(`write-${index}`).digest("hex"),
            requestId: randomUUID(),
          }),
      ),
    );
    await expect(
      admitTriggerControlRequest(database, {
        ...triggerBinding,
        action: "trigger.write",
        occurrenceId: occurrence.id,
        requestFingerprint: createHash("sha256").update("write-over-limit").digest("hex"),
        requestId: randomUUID(),
      }),
    ).resolves.toMatchObject({
      wasDuplicate: false,
    });
    // Exact retries retain their identity without limiting distinct operations.
    await expect(
      admitTriggerControlRequest(database, {
        ...triggerBinding,
        action: "trigger.read",
        occurrenceId: occurrence.id,
        requestFingerprint: createHash("sha256").update("read-after-write").digest("hex"),
        requestId: randomUUID(),
      }),
    ).resolves.toMatchObject({
      actionClass: "trigger.read",
      wasDuplicate: false,
    });
    await Promise.all(
      Array.from(
        {
          length: 10,
        },
        async (_, index) =>
          admitTriggerControlRequest(database, {
            ...triggerBinding,
            action: "thread.delegate",
            occurrenceId: occurrence.id,
            requestFingerprint: createHash("sha256").update(`delegate-${index}`).digest("hex"),
            requestId: randomUUID(),
          }),
      ),
    );
    await expect(
      admitTriggerControlRequest(database, {
        ...triggerBinding,
        action: "thread.delegate",
        occurrenceId: occurrence.id,
        requestFingerprint: createHash("sha256").update("delegate-over-limit").digest("hex"),
        requestId: randomUUID(),
      }),
    ).resolves.toMatchObject({
      wasDuplicate: false,
    });
    await expect(
      admitTriggerControlRequest(database, {
        ...triggerBinding,
        action: "thread.message",
        occurrenceId: occurrence.id,
        requestFingerprint: createHash("sha256").update("message-after-delegate").digest("hex"),
        requestId: randomUUID(),
      }),
    ).resolves.toMatchObject({
      actionClass: "thread.message",
      wasDuplicate: false,
    });
    await expect(
      admitTriggerControlRequest(database, {
        ...triggerBinding,
        action: "trigger.write",
        occurrenceId: createId("triggerOccurrence"),
        requestFingerprint: createHash("sha256").update("unknown-occurrence").digest("hex"),
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
  });
});
