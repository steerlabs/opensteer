import {
  DeviceFactsSchema,
  type DeviceId,
  type DeviceNeed,
  type Request,
  type RequestId,
} from "@opensteer/core";
import type { Kysely } from "kysely";
import { expect } from "vitest";
import { devicePermissionRequestsMigrationName } from "./device-permission-requests-migration.js";
import { replayMigrations } from "./migration-replay.test-support.js";
import { drawableItems, itemView } from "./personal-sync-store.js";
import { RequestStore } from "./request-store.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";
import { describeStore } from "./store.integration.test-support.js";

const reason = "Read ~/Library/Mail to find the invoice.";
const longName = "Studio Mac ".repeat(14).trim();

function permissionNeed(
  deviceId: DeviceId,
  deviceName: string,
  permission: "full-disk-access" | "accessibility",
): DeviceNeed {
  return {
    kind: "os-permission",
    deviceId,
    deviceName,
    permission,
    state: "denied",
    settledOn: "device",
  };
}

/** The Request as the release before kept it: a kind of its own, with no settlement. */
async function asFullDiskAccessRequest(
  database: Kysely<DatabaseSchema>,
  id: RequestId,
  deviceId: DeviceId,
  machineName: string,
) {
  const kind = "machine.full-disk-access" as Request["kind"];
  await database
    .updateTable("requests")
    .set({
      kind,
      requiredActor: "requester",
      payload: jsonValue({ kind, machineId: deviceId, machineName, reason } as never),
      presentation: jsonValue({
        kind: "external",
        subject: { kind: "machine", id: deviceId },
        title: `Allow macOS Full Disk Access on ${machineName}`,
        detail: reason,
      }),
      settlement: null,
    })
    .where("id", "=", id)
    .execute();
  const card = await database
    .selectFrom("transcriptItems")
    .select("view")
    .where("requestId", "=", id)
    .executeTakeFirst();
  if (card)
    await database
      .updateTable("transcriptItems")
      .set({ view: jsonValue({ ...card.view, requestKind: kind }) })
      .where("requestId", "=", id)
      .execute();
}

const stored = async (database: Kysely<DatabaseSchema>) => ({
  requests: await database.selectFrom("requests").selectAll().orderBy("id").execute(),
  cards: await database.selectFrom("transcriptItems").selectAll().orderBy("id").execute(),
  devices: await database.selectFrom("devices").selectAll().orderBy("id").execute(),
});

describeStore("what devices were asked for before the upgrade", (it) => {
  it("keeps every Full Disk Access Request, and the device still answers a waiting one", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const task = await storeFixture.startRunFixture("full-disk-access");
    const deviceId = await store.requireSelfDeviceId(task.runnerId);
    const ask = async (callId: string, name = "Studio Mac") =>
      store.requests.createDeviceNeedsRequest({
        callId,
        deviceId,
        deviceName: "Studio Mac",
        // Each a Request of its own, as the old kind never joined two.
        needs: [permissionNeed(deviceId, name.slice(0, 120), "full-disk-access")],
        title: "Full Disk Access is off",
        originatingRunId: task.run.id,
        originatingThreadId: task.thread.id,
        requestedBy: task.userId,
      });
    const settle = (permissions: { readonly "full-disk-access": "granted" | "denied" }) =>
      store.requests.settleDeviceNeedsForDevice(deviceId, {
        deviceId,
        online: true,
        asleep: false,
        switches: {},
        facts: { permissions },
      });

    const allowed = await ask("allowed");
    await settle({ "full-disk-access": "granted" });
    await asFullDiskAccessRequest(database, allowed.request.id, deviceId, "Studio Mac");
    const declined = await ask("declined");
    await store.requests.answerPersonQuestion({
      requestId: declined.request.id,
      expectedRevision: (await store.requests.revision(declined.request.id))!,
      resolvedBy: task.userId,
      response: { kind: "external", value: { decision: "declined" } },
    });
    await asFullDiskAccessRequest(database, declined.request.id, deviceId, "Studio Mac");
    const waiting = await ask("waiting");
    await asFullDiskAccessRequest(database, waiting.request.id, deviceId, "Studio Mac");
    const longNamed = await ask("long-named");
    await asFullDiskAccessRequest(database, longNamed.request.id, deviceId, longName);
    const before = await stored(database);

    await replayMigrations(database, devicePermissionRequestsMigrationName);

    // Only how each is asked changed: who asked, where, when and the answer are as they were.
    const after = await stored(database);
    const asked = new Set(["kind", "payload", "presentation", "requiredActor", "settlement"]);
    const unchanged = (row: (typeof before.requests)[number]) =>
      Object.entries(row).filter(([column]) => !asked.has(column));
    expect(after.requests.map(unchanged)).toEqual(before.requests.map(unchanged));

    const requests = new RequestStore(database);
    expect(await requests.get(waiting.request.id)).toMatchObject({
      kind: "person.question",
      status: "pending",
      payload: { kind: "person.question" },
      presentation: {
        kind: "external",
        title: "Full Disk Access is off on Studio Mac",
        detail: reason,
      },
      settlement: {
        mode: "device-report",
        subjectKind: "device-needs",
        deviceId,
        needs: [permissionNeed(deviceId, "Studio Mac", "full-disk-access")],
      },
    });
    expect((await requests.get(longNamed.request.id))?.settlement?.deviceName).toBe(
      longName.slice(0, 120),
    );
    for (const [id, status, decision] of [
      [allowed.request.id, "fulfilled", "fulfilled"],
      [declined.request.id, "declined", "declined"],
    ] as const)
      expect(await requests.get(id)).toMatchObject({
        status,
        presentation: { detail: reason },
        response: { value: { decision } },
      });

    // The task reads them back in its transcript, and asking again finds the one that waits.
    const items = await database
      .transaction()
      .execute((tx) =>
        drawableItems(tx, { kind: "thread", threadId: task.thread.id })
          .where("kind", "=", "request")
          .orderBy("position")
          .execute(),
      );
    expect(items.map((item) => itemView(item))).toMatchObject([
      { requestId: allowed.request.id, requestKind: "person.question" },
      { requestId: declined.request.id, requestKind: "person.question" },
    ]);
    expect(await ask("asked again")).toMatchObject({
      replayed: true,
      request: { id: waiting.request.id },
    });
    expect((await settle({ "full-disk-access": "denied" })).requests).toEqual([]);
    const answered = await settle({ "full-disk-access": "granted" });
    expect(answered.requests.map(({ id }) => id).sort()).toEqual(
      [waiting.request.id, longNamed.request.id].sort(),
    );
  });

  it("takes the System Settings button off a Request and leaves every other action", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const task = await storeFixture.startRunFixture("settings-button");
    const deviceId = await store.requireSelfDeviceId(task.runnerId);
    const actions = [
      { kind: "open-system-settings", label: "Open System Settings", pane: "accessibility" },
      { kind: "restart-app", label: "Restart Opensteer" },
      { kind: "open-url", label: "Open", url: "https://example.test/" },
      null,
    ] as const;
    const asked: { readonly id: RequestId; readonly request: Request }[] = [];
    for (const [index, externalAction] of actions.entries()) {
      const { request } = await store.requests.createDeviceNeedsRequest({
        callId: `action-${index}`,
        deviceId,
        deviceName: "Studio Mac",
        // A call of its own each time: the same needs would join the Request before.
        needs: [
          permissionNeed(deviceId, "Studio Mac", "accessibility"),
          {
            kind: "update",
            deviceId,
            deviceName: "Studio Mac",
            minVersion: `1.0.${index}`,
            settledOn: "device",
          },
        ],
        title: "Computer Use is off on Studio Mac",
        originatingRunId: task.run.id,
        originatingThreadId: task.thread.id,
        requestedBy: task.userId,
      });
      asked.push({ id: request.id, request });
      if (externalAction)
        await database
          .updateTable("requests")
          .set({ settlement: { ...request.settlement, externalAction } })
          .where("id", "=", request.id)
          .execute();
    }

    await replayMigrations(database, devicePermissionRequestsMigrationName);

    const requests = new RequestStore(database);
    const [settings, restart, link, plain] = asked;
    for (const { id, request } of [settings!, restart!, plain!])
      expect(await requests.get(id)).toEqual(request);
    expect((await requests.get(link!.id))?.settlement).toEqual({
      ...link!.request.settlement,
      externalAction: actions[2],
    });
  });

  it("forgets only a Full Disk Access that could be the Apple Data app's, and runs again safely", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const task = await storeFixture.startRunFixture("old-facts");
    const deviceId = await store.requireSelfDeviceId(task.runnerId);
    const facts = {
      permissions: { accessibility: "granted", automation: "requestable" },
      power: "awake",
      asleepSince: null,
      runtimeVersion: "0.2.30",
      passwordsAvailable: true,
      reportedAt: "2026-12-01T00:00:00.000Z",
    } as const;
    await database
      .updateTable("devices")
      .set({
        facts: jsonValue({
          ...facts,
          permissions: { ...facts.permissions, "full-disk-access": "granted" },
        }),
      })
      .where("id", "=", deviceId)
      .execute();
    const { request } = await store.requests.createDeviceNeedsRequest({
      callId: "waiting",
      deviceId,
      deviceName: "Studio Mac",
      needs: [permissionNeed(deviceId, "Studio Mac", "full-disk-access")],
      title: "Full Disk Access is off on Studio Mac",
      originatingRunId: task.run.id,
      originatingThreadId: task.thread.id,
      requestedBy: task.userId,
    });
    await asFullDiskAccessRequest(database, request.id, deviceId, "Studio Mac");
    const epoch = () =>
      database.selectFrom("clientSyncState").select("epoch").executeTakeFirstOrThrow();
    const epochBefore = await epoch();

    await replayMigrations(database, devicePermissionRequestsMigrationName);

    const device = await database
      .selectFrom("devices")
      .select("facts")
      .where("id", "=", deviceId)
      .executeTakeFirstOrThrow();
    expect(DeviceFactsSchema.parse(device.facts)).toEqual(facts);
    // A client that kept the old kind reads its tasks again.
    expect(await epoch()).not.toEqual(epochBefore);

    const once = await stored(database);
    await replayMigrations(database, devicePermissionRequestsMigrationName);
    expect(await stored(database)).toEqual(once);
  });
});
