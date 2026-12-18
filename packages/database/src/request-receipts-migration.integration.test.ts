import {
  TabIdSchema,
  createId,
  tabLayoutIds,
  type DeviceId,
  type TabTarget,
} from "@opensteer/core";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { createHash, randomUUID } from "node:crypto";
import { expect } from "vitest";
import { replayMigrations } from "./migration-replay.test-support.js";
import { requestReceiptsMigrationName } from "./request-receipts-migration.js";
import { jsonValue, principalIdForUser } from "./store-primitives.js";
import { describeStore } from "./store.integration.test-support.js";
import { TabStore } from "./tab-store.js";

const digest = (value: unknown) =>
  `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
const operation = (key: string) => createHash("sha256").update(key).digest("hex");

describeStore("the receipts requests left before the upgrade", (it) => {
  it("keep only what was asked and its answer's ids, and still answer a retry", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("receipts");
    const ownerId = f.userId;
    const computerId: DeviceId = await storeFixture.store.requireSelfDeviceId(f.runnerId);
    const tabs = new TabStore(database);
    const tab = () => {
      const pluginId = `app_${randomUUID()}`;
      return {
        write: {
          id: TabIdSchema.parse(`tab_${randomUUID()}`),
          ownerId,
          computerId,
          kind: "plugin",
          title: "Private app",
          pluginId,
          openedBy: "person",
        },
        target: { kind: "plugin", pluginId } satisfies TabTarget,
      } as const;
    };
    const kept = tab(),
      closed = tab();
    await tabs.open(kept.write, operation("kept"), kept.target);
    await tabs.open(closed.write, operation("closed"), closed.target);
    const grouped = await tabs.organize(
      ownerId,
      { tabIds: [kept.write.id, closed.write.id], group: { name: "Private", color: "blue" } },
      operation("group"),
    );
    const item = grouped.layout.items[0]!;
    if (item.kind !== "group") throw new Error("The group was not made");
    const { groupId } = item.group;
    await tabs.closeGroup(
      ownerId,
      groupId,
      operation("close"),
      undefined,
      (row) => row.id !== kept.write.id,
    );
    const now = await tabs.snapshot(ownerId);

    // As the release before wrote them: the request in full, and the tab list beside the answer.
    await database.deleteFrom("commands").where("type", "like", "tab.%").execute();
    const actorPrincipalId = await database
      .transaction()
      .execute((tx) => principalIdForUser(tx, ownerId));
    const insert = async (type: string, key: string, payload: unknown) =>
      database
        .insertInto("commands")
        .values({
          id: createId("command"),
          requestedBy: ownerId,
          actorPrincipalId,
          authoritySource: jsonValue({ kind: "personal" }),
          idempotencyKey: key,
          type,
          payload: jsonValue(payload),
          status: "succeeded",
          environmentId: null,
          threadId: null,
          runId: null,
          dispatcherId: null,
          lastError: null,
        })
        .execute();
    const opened = { tabIds: [kept.write.id], layout: grouped.layout };
    const page = { ...kept.write, kind: "page", url: "https://private.test/", title: "Private" };
    await insert("tab.open", operation("kept"), {
      request: canonicalJson(kept.target),
      result: opened,
    });
    await insert("tab.open", operation("guest"), { request: digest("guest"), result: opened });
    await insert("tab.open", `person-page:bsn_1:${kept.write.id}`, {
      request: canonicalJson(page),
      result: opened,
    });
    await insert("tab.close", `physical-close:bsn_1:${kept.write.id}:1`, {
      request: canonicalJson({ tabIds: [kept.write.id] }),
      result: opened,
    });
    await insert("tab.group.close", operation("close"), {
      request: canonicalJson({ groupId }),
      result: { tabIds: [closed.write.id], layout: now.layout },
    });
    await insert("tab.group.close", operation("close-whole"), {
      request: canonicalJson({ groupId: "tgp_gone" }),
      result: { tabIds: [], layout: now.layout },
    });
    const synced = { tabIds: [], closedTabIds: [], closedGuestTabIds: [], closeTabIds: [] };
    await insert("tab.syncLocal", operation("sync"), {
      request: digest("sync"),
      result: { ...synced, layout: now.layout },
    });
    const selection = { providerId: "codex", modelId: "gpt", options: {} };
    const change = { continuation: null, harnessInstanceId: "hin_1", threadId: f.threadId };
    await insert("thread.execution.update", "switch", {
      ...change,
      continuationIdentity: { providerId: "codex", identity: "login" },
      modelSelection: { ...selection, nativeModelId: "gpt-native" },
    });
    await insert("thread.archive", "other", { request: "left alone", result: { layout: 1 } });

    await replayMigrations(database, requestReceiptsMigrationName);

    const receipts = await database
      .selectFrom("commands")
      .select(["idempotencyKey", "payload"])
      .where((eb) =>
        eb.or([
          eb("type", "like", "tab.%"),
          eb("type", "in", ["thread.execution.update", "thread.archive"]),
        ]),
      )
      .execute();
    expect(Object.fromEntries(receipts.map((row) => [row.idempotencyKey, row.payload]))).toEqual({
      [operation("kept")]: { request: digest(kept.target), result: { tabIds: [kept.write.id] } },
      [operation("guest")]: { request: digest("guest"), result: { tabIds: [kept.write.id] } },
      [operation("close")]: {
        request: digest({ groupId }),
        result: { tabIds: [closed.write.id], keptTabIds: [kept.write.id] },
      },
      [operation("close-whole")]: {
        request: digest({ groupId: "tgp_gone" }),
        result: { tabIds: [], keptTabIds: [] },
      },
      [operation("sync")]: { request: digest("sync"), result: synced },
      switch: { ...change, modelSelection: selection },
      other: { request: "left alone", result: { layout: 1 } },
    });
    // A retry from before the upgrade is the same request after it; another under its key is not.
    expect(await tabs.open(kept.write, operation("kept"), kept.target)).toEqual({
      tabIds: [kept.write.id],
      layout: now.layout,
    });
    expect(await tabs.closeGroup(ownerId, groupId, operation("close"))).toEqual({
      tabIds: [closed.write.id],
      keptTabIds: [kept.write.id],
      layout: now.layout,
    });
    await expect(tabs.open(kept.write, operation("kept"), closed.target)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(tabLayoutIds((await tabs.snapshot(ownerId)).layout)).toEqual([kept.write.id]);
  });
});
