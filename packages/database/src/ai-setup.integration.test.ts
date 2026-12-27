import { expect } from "vitest";
import { putCompanyInForce } from "./company.test-support.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { createId, HarnessIdSchema } from "@opensteer/core";
import { describeStore, testReadyHarnessCatalog } from "./store.integration.test-support.js";
import { findPersonalSettings, initializePersonalSettings } from "./personal-settings-store.js";
import { discardHarnessCatalog } from "./harness-store.js";

describeStore("AI setup", (it) => {
  it("only the owner can finish, once", async ({ storeFixture: { database, store } }) => {
    const { userId } = await seedPersonalFixture(database, "/tmp/ai-finish");
    const finish = (id = userId) => store.notificationState.finishAiSetup({ userId: id });
    await expect(finish(createId("user"))).rejects.toMatchObject({ code: "forbidden" });
    expect((await findPersonalSettings(database))?.aiSetup).toBe("due");
    await finish();
    const revision = async () =>
      (
        await database
          .selectFrom("clientSyncState")
          .select("resourceRevisions")
          .executeTakeFirstOrThrow()
      ).resourceRevisions.settings;
    const first = await revision();
    await finish();
    expect(await revision()).toEqual(first);
    expect((await findPersonalSettings(database))?.aiSetup).toBe("done");
  });
  it("asks nobody whose company gives the only AI accounts, and asks again once it does not", async ({
    storeFixture: { database },
  }) => {
    await seedPersonalFixture(database, "/tmp/ai-company");
    const asked = async () => (await findPersonalSettings(database))?.aiSetup;
    putCompanyInForce(database, { name: "Acme" });
    expect(await asked()).toBe("due");
    putCompanyInForce(database, { name: "Acme", limits: { companyOnly: ["accounts"] } });
    expect(await asked()).toBe("done");
    putCompanyInForce(database, null);
    expect(await asked()).toBe("due");
  });
  it("finishes only on a runnable accepted capture, even with concurrent captures and a later sign-out", async ({
    storeFixture: { database, store },
  }) => {
    const { environmentId } = await seedPersonalFixture(database, "/tmp/ai-ready");
    const harnessInstance = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Fixture",
      stateKind: "isolated",
    });
    const { id, runtimeRevision } = harnessInstance;
    const ready = testReadyHarnessCatalog(id);
    if (ready.status !== "ready") throw new Error("Expected ready catalog");
    const failed = () =>
      store.recordHarnessCatalogs({
        environmentId,
        catalogs: [
          HarnessInstanceCatalogSchema.parse({
            driverKind: "native",
            harnessInstanceId: id,
            models: [],
            status: "authentication-required",
            detail: "Sign in",
          }),
        ],
        expectedRevisions: new Map([[id, runtimeRevision]]),
      });
    const record = (models = ready.models, revision = runtimeRevision) =>
      store.recordHarnessCatalogs({
        environmentId,
        catalogs: [{ ...ready, models }],
        expectedRevisions: new Map([[id, revision]]),
      });
    const settings = async () =>
      await database.selectFrom("personalSettings").selectAll().executeTakeFirstOrThrow();
    const revision = async () =>
      (
        await database
          .selectFrom("clientSyncState")
          .select("resourceRevisions")
          .executeTakeFirstOrThrow()
      ).resourceRevisions.settings;
    const before = await revision();
    await failed();
    await record([]);
    await record(ready.models.map((m) => ({ ...m, unavailableReason: "Unavailable" })));
    await record(ready.models, runtimeRevision + 1);
    expect((await settings()).aiSetupDoneAt).toBeNull();
    expect(await revision()).toEqual(before);
    await Promise.all([record(), record()]);
    const first = await settings();
    expect(first.aiSetupDoneAt).not.toBeNull();
    const after = await revision();
    expect(after).not.toEqual(before);
    await discardHarnessCatalog(database, environmentId, id);
    await failed();
    await record([]);
    await record();
    expect((await settings()).aiSetupDoneAt).toEqual(first.aiSetupDoneAt);
    expect(await revision()).toEqual(after);
    await store.removeHarnessInstance(environmentId, id);
    expect((await settings()).aiSetupDoneAt).toEqual(first.aiSetupDoneAt);
  });
  it("starts done when a working AI arrives before settings", async ({
    storeFixture: { database, store },
  }) => {
    const { environmentId, userId, agentHome } = await seedPersonalFixture(
      database,
      "/tmp/ai-early",
    );
    const harness = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Early",
      stateKind: "isolated",
    });
    await database.deleteFrom("personalSettings").execute();
    await store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harness.id)],
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    await initializePersonalSettings(database, userId, agentHome);
    expect((await findPersonalSettings(database))?.aiSetup).toBe("done");
  });
});
