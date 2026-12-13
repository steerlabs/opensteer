import { DeviceIdSchema, OpensteerError, TabIdSchema } from "@opensteer/core";
import { createBrowserSessionId } from "@opensteer/protocol";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { tabDatabaseFixture } from "../tabs/tab-service.integration.test-support.js";

const integration = describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);
integration("reopen tab admission", () => {
  it("rolls back refused admission and replays concurrent reopen with the same tab identity for saved profile tabs", async () => {
    const f = await tabDatabaseFixture();
    await f.database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", f.runnerId)
      .execute();
    const profile = await f.store.createBrowserProfile({
      name: "Saved Profile",
      ownerId: f.ownerId,
      homeRunnerId: f.runnerId,
      idempotencyKey: "reopen-profile",
    });
    await f.store.bindBrowserProfile({
      version: 1,
      profileId: profile.id,
      deploymentId: f.deploymentId,
      runnerId: f.runnerId,
      storageInstanceId: randomUUID(),
      bindingId: randomUUID(),
      engine: "chromium",
    });
    const tabId = TabIdSchema.parse(`tab_${randomUUID()}`);
    const sessionId = createBrowserSessionId();
    await f.store.createBrowserSession({
      id: sessionId,
      ownerId: f.ownerId,
      runnerId: f.runnerId,
      origin: "agent",
      placementKey: "reopen",
      profileId: profile.id,
      runtimeId: "test",
    });
    await f.tabs.open(
      {
        id: tabId,
        ownerId: f.ownerId,
        computerId: DeviceIdSchema.parse(f.runnerId),
        kind: "page",
        title: "Saved",
        url: "https://saved.test/path#hash",
        profileId: profile.id,
        profileName: profile.name,
        openedBy: "person",
        pageBinding: { lineageId: sessionId, sessionId, surfaceId: tabId },
      },
      "open",
    );
    await f.tabs.close(f.ownerId, [tabId], "close");
    const closed = await f.tabs.get(f.ownerId, tabId, true);
    await expect(
      f.tabs.reopen(f.ownerId, tabId, "refused", async () => {
        throw new OpensteerError({ code: "not_found", message: "Tab unavailable" });
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await f.tabs.get(f.ownerId, tabId, true)).toEqual(closed);
    const [a, b] = await Promise.all([
      f.tabs.reopen(f.ownerId, tabId, "reopen"),
      f.tabs.reopen(f.ownerId, tabId, "reopen"),
    ]);
    expect(a).toEqual(b);
    expect(a.tabIds).toEqual([tabId]);
    // The close let go of its page in its own commit: reopened, the tab keeps its identity and
    // address and loads them in a page of its own.
    expect(await f.tabs.get(f.ownerId, tabId)).toMatchObject({
      id: tabId,
      generation: 3,
      title: "Saved",
      url: "https://saved.test/path#hash",
      pageBinding: null,
    });
    expect((await f.tabs.snapshot(f.ownerId)).rows).toHaveLength(1);
    await expect(f.tabs.reopen(f.ownerId, undefined, "nothing-closed")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("hard-deletes Guest tabs on close and never reopens them", async () => {
    const f = await tabDatabaseFixture();
    const guestTabId = TabIdSchema.parse(`tab_${randomUUID()}`);
    const sessionId = createBrowserSessionId();
    await f.store.createBrowserSession({
      id: sessionId,
      ownerId: f.ownerId,
      runnerId: f.runnerId,
      origin: "agent",
      placementKey: "guest-zero-trace",
      profileId: null,
      runtimeId: "test",
    });
    await f.tabs.open(
      {
        id: guestTabId,
        ownerId: f.ownerId,
        computerId: DeviceIdSchema.parse(f.runnerId),
        kind: "page",
        title: "Ephemeral Guest",
        url: "https://guest-secret.test/private",
        profileId: null,
        profileName: null,
        openedBy: "person",
        pageBinding: { lineageId: sessionId, sessionId, surfaceId: guestTabId },
      },
      "open-guest",
    );
    await f.tabs.close(f.ownerId, [guestTabId], "close-guest");
    // Hard-deleted: not even includeClosed finds a trace in personal_tabs.
    expect(await f.tabs.get(f.ownerId, guestTabId, true)).toBeNull();
    await expect(
      f.tabs.reopen(f.ownerId, guestTabId, "reopen-guest-explicit"),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(f.tabs.reopen(f.ownerId, undefined, "reopen-guest-latest")).rejects.toMatchObject({
      code: "not_found",
    });
  });
});
