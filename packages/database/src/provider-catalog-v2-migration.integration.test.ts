import { ExecutionPreferencesSchema, HarnessIdSchema } from "@opensteer/core";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { expect } from "vitest";
import { replayMigrations } from "./migration-replay.test-support.js";
import { providerCatalogV2MigrationName } from "./provider-catalog-v2-migration.js";
import { jsonValue } from "./store-primitives.js";
import { describeStore } from "./store.integration.test-support.js";

describeStore("0231_provider_catalog_v2 upgrade migration", (it) => {
  it("extracts legacy update-required rows out of models, initializes catalog/preference fields, and preserves user data", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const f = await storeFixture.startRunFixture("catalog-v2-upgrade");
    const harness = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("claude"),
      environmentId: f.environmentId,
      name: "Claude Code",
      sourceId: "anthropic",
      stateKind: "ambient",
    });

    // Seed a legacy pre-0230 catalog row (with an injected update-required model row and no v2 fields)
    // plus a legacy execution_preferences object lacking favorites/hiddenModels.
    const legacyCapturedAt = new Date("2026-06-01T12:00:00.000Z");
    const legacyCatalog = {
      connections: [],
      continuationIdentity: {
        continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
        driverKind: HarnessIdSchema.parse("claude"),
      },
      driverKind: HarnessIdSchema.parse("claude"),
      harnessInstanceId: harness.id,
      models: [
        {
          displayName: "Claude Sonnet 4.6",
          isDefault: true,
          modelId: "claude-sonnet-4-6",
          options: [],
          providerId: "anthropic",
        },
        {
          displayName: "Claude Opus 5.5",
          isDefault: false,
          modelId: "claude-opus-5-5",
          options: [],
          providerId: "anthropic",
          unavailableReason: "Requires Claude Code 2.1.105 or later.",
        },
      ],
      setupMethods: [],
      status: "ready",
    };

    await database
      .insertInto("harnessCatalogs")
      .values({
        capturedAt: legacyCapturedAt,
        catalog: jsonValue(legacyCatalog) as never,
        environmentId: f.environmentId,
        harnessInstanceId: harness.id,
        lastReadyAt: null,
        retained: false,
      })
      .onConflict((oc) =>
        oc.columns(["environmentId", "harnessInstanceId"]).doUpdateSet({
          capturedAt: legacyCapturedAt,
          catalog: jsonValue(legacyCatalog) as never,
          lastReadyAt: null,
          retained: false,
        }),
      )
      .execute();

    // Ensure a personal_settings row exists, then write legacy execution_preferences JSONB
    // lacking favorites/hiddenModels while preserving existing history & allowedModels.
    await store.rememberExecutionChoice(f.userId, { accessMode: "full-access" });
    await database
      .updateTable("personalSettings")
      .set({
        executionPreferences: jsonValue({
          accessMode: "full-access",
          allowedModels: [{ modelId: "claude-sonnet-4-6", providerId: "anthropic" }],
          history: [
            {
              environmentId: f.environmentId,
              harnessInstanceId: harness.id,
              modelSelection: {
                modelId: "claude-sonnet-4-6",
                options: {},
                providerId: "anthropic",
              },
            },
          ],
        }) as never,
      })
      .where("ownerId", "=", f.userId)
      .execute();

    await replayMigrations(database, providerCatalogV2MigrationName);

    const catalogs = await store.listHarnessCatalogs([f.environmentId]);
    const upgraded = catalogs.find((entry) => entry.harnessInstanceId === harness.id);
    expect(upgraded).toBeDefined();
    expect(upgraded?.lastReadyAt?.toISOString()).toBe(legacyCapturedAt.toISOString());
    expect(upgraded?.retained).toBe(false);
    // Migrated catalog JSON must strictly validate against HarnessInstanceCatalogSchema.
    const parsedCatalog = HarnessInstanceCatalogSchema.parse(upgraded?.catalog);
    expect(parsedCatalog.status).toBe("ready");
    if (parsedCatalog.status === "ready") {
      expect(parsedCatalog.completeness).toBe("complete");
      expect(parsedCatalog.subProviders).toEqual([]);
      expect(parsedCatalog.models.map((m) => m.modelId)).toEqual(["claude-sonnet-4-6"]);
      expect(parsedCatalog.updateRequiredModels).toEqual([
        {
          displayName: "Claude Opus 5.5",
          minVersion: "2.1.105",
          modelId: "claude-opus-5-5",
          providerId: "anthropic",
          reason: "Requires Claude Code 2.1.105 or later.",
        },
      ]);
    }

    const prefs = ExecutionPreferencesSchema.parse(await store.getExecutionPreferences(f.userId));
    expect(prefs.favorites).toEqual([]);
    expect(prefs.hiddenModels).toEqual([]);
    expect(prefs.allowedModels).toEqual([
      { modelId: "claude-sonnet-4-6", providerId: "anthropic" },
    ]);
    expect(prefs.history[0]?.harnessInstanceId).toBe(harness.id);
  });

  it("caps >64 extracted update-required rows and preserves models when every legacy row required an update", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const f = await storeFixture.startRunFixture("catalog-v2-bounds");
    const cappedHarness = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("codex"),
      environmentId: f.environmentId,
      name: "Codex Capped",
      sourceId: "openai",
      stateKind: "ambient",
    });
    const allBlockedHarness = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("claude"),
      environmentId: f.environmentId,
      name: "Claude Blocked",
      sourceId: "anthropic",
      stateKind: "ambient",
    });
    const capturedAt = new Date("2026-06-02T12:00:00.000Z");

    const overflowLegacyCatalog = {
      connections: [],
      continuationIdentity: {
        continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
        driverKind: HarnessIdSchema.parse("codex"),
      },
      driverKind: HarnessIdSchema.parse("codex"),
      harnessInstanceId: cappedHarness.id,
      models: [
        {
          displayName: "GPT-5.4",
          isDefault: true,
          modelId: "gpt-5.4",
          options: [],
          providerId: "openai",
        },
        ...Array.from({ length: 70 }, (_, i) => ({
          displayName: `Future Model ${i}`,
          isDefault: false,
          modelId: `future-${i}`,
          options: [],
          providerId: "openai",
          unavailableReason: `Requires Codex 1.0.${i} or later.`,
        })),
      ],
      setupMethods: [],
      status: "ready",
    };

    const allBlockedLegacyCatalog = {
      connections: [],
      continuationIdentity: {
        continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
        driverKind: HarnessIdSchema.parse("claude"),
      },
      driverKind: HarnessIdSchema.parse("claude"),
      harnessInstanceId: allBlockedHarness.id,
      models: [
        {
          displayName: "Claude Opus 5.5",
          isDefault: true,
          modelId: "claude-opus-5-5",
          options: [],
          providerId: "anthropic",
          unavailableReason: "Requires Claude Code 2.1.280 or later.",
        },
      ],
      setupMethods: [],
      status: "ready",
    };

    for (const [id, payload] of [
      [cappedHarness.id, overflowLegacyCatalog],
      [allBlockedHarness.id, allBlockedLegacyCatalog],
    ] as const) {
      await database
        .insertInto("harnessCatalogs")
        .values({
          capturedAt,
          catalog: jsonValue(payload) as never,
          environmentId: f.environmentId,
          harnessInstanceId: id,
          lastReadyAt: null,
          retained: false,
        })
        .onConflict((oc) =>
          oc.columns(["environmentId", "harnessInstanceId"]).doUpdateSet({
            capturedAt,
            catalog: jsonValue(payload) as never,
            lastReadyAt: null,
            retained: false,
          }),
        )
        .execute();
    }

    await replayMigrations(database, providerCatalogV2MigrationName);

    const rows = await store.listHarnessCatalogs([f.environmentId]);
    const capped = HarnessInstanceCatalogSchema.parse(
      rows.find((entry) => entry.harnessInstanceId === cappedHarness.id)?.catalog,
    );
    expect(capped.status).toBe("ready");
    if (capped.status === "ready") {
      expect(capped.models.map((m) => m.modelId)).toEqual(["gpt-5.4"]);
      expect(capped.updateRequiredModels).toHaveLength(64);
    }

    const allBlocked = HarnessInstanceCatalogSchema.parse(
      rows.find((entry) => entry.harnessInstanceId === allBlockedHarness.id)?.catalog,
    );
    expect(allBlocked.status).toBe("ready");
    if (allBlocked.status === "ready") {
      expect(allBlocked.models.map((m) => m.modelId)).toEqual(["claude-opus-5-5"]);
      expect(allBlocked.updateRequiredModels).toEqual([]);
    }
  });

  it("moves only the catalog revision, and only for a changed catalog, and persists retained metadata", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const f = await storeFixture.startRunFixture("catalog-v2-dedup");
    const harness = await store.createHarnessInstance({
      accentColor: "violet",
      config: {},
      driverKind: HarnessIdSchema.parse("fx"),
      environmentId: f.environmentId,
      name: "fx",
      sourceId: "fx",
      stateKind: "ambient",
    });
    expect(harness.accentColor).toBe("violet");

    const readyCatalog = HarnessInstanceCatalogSchema.parse({
      completeness: "complete",
      connections: [],
      continuationIdentity: {
        continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
        driverKind: HarnessIdSchema.parse("fx"),
      },
      driverKind: HarnessIdSchema.parse("fx"),
      harnessInstanceId: harness.id,
      models: [
        {
          displayName: "Claude Opus 4.6",
          isDefault: true,
          modelId: "gateway/claude-opus-4-6",
          options: [],
          providerId: "anthropic",
          subProviderId: "gateway",
        },
      ],
      setupMethods: [],
      status: "ready",
      subProviders: [{ id: "gateway", label: "Gateway" }],
      updateRequiredModels: [],
    });
    const expectedRevisions = new Map([[harness.id, harness.runtimeRevision]]);
    const readRevision = async (kind: "environment" | "harness-catalog") =>
      (
        await database
          .selectFrom("clientSyncState")
          .select("resourceRevisions")
          .executeTakeFirstOrThrow()
      ).resourceRevisions[kind];
    const readCatalogRevision = () => readRevision("harness-catalog");
    // An environment's answer carries no catalogs, so no catalog write may make apps read it again.
    const environmentRevision = await readRevision("environment");

    await store.recordHarnessCatalogs({
      catalogs: [readyCatalog],
      environmentId: f.environmentId,
      expectedRevisions,
    });
    const revAfterFirst = await readCatalogRevision();

    // Writing the exact same semantic catalog again must NOT bump harness-catalog revision.
    await store.recordHarnessCatalogs({
      catalogs: [readyCatalog],
      environmentId: f.environmentId,
      expectedRevisions,
    });
    const revAfterDuplicate = await readCatalogRevision();
    expect(revAfterDuplicate).toBe(revAfterFirst);

    // Writing a retained fallback catalog preserves lastReadyAt and flips retained=true.
    const retainedAt = new Date("2026-06-01T12:00:00.000Z");
    await store.recordHarnessCatalogs({
      catalogs: [{ ...readyCatalog, detail: "Retained after transient probe error." }],
      environmentId: f.environmentId,
      expectedRevisions,
      retention: new Map([[harness.id, { lastReadyAt: retainedAt, retained: true }]]),
    });
    const revAfterRetained = await readCatalogRevision();
    expect(revAfterRetained).not.toBe(revAfterFirst);

    const stored = (await store.listHarnessCatalogs([f.environmentId])).find(
      (entry) => entry.harnessInstanceId === harness.id,
    );
    expect(stored?.retained).toBe(true);
    expect(stored?.lastReadyAt?.toISOString()).toBe(retainedAt.toISOString());

    await store.discardHarnessCatalog(f.environmentId, harness.id);
    const revAfterDiscard = await readCatalogRevision();
    expect(revAfterDiscard).not.toBe(revAfterRetained);
    // Nothing left to discard: nothing to announce.
    await store.discardHarnessCatalog(f.environmentId, harness.id);
    expect(await readCatalogRevision()).toBe(revAfterDiscard);

    expect(await readRevision("environment")).toBe(environmentRevision);
  });
});
