import { randomUUID } from "node:crypto";
import type { RunnerId } from "@opensteer/core";
import { ChannelStore, setAccessRule } from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import type { AccessChange } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect } from "vitest";
import { addMac, installMacPlugin } from "../plugins/parts/mac-app.test-support.js";
import { ChannelService } from "./channel-service.js";

const bundleId = "com.opensteer.plugin.apple-messages";

describeStore("where iMessage can be set up", (it) => {
  it("lists each Mac Messages is on with what it is missing, and takes exactly the one that misses nothing", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const f = await storeFixture.startRunFixture("channel-computers");
    // As after a Mac was set up again: its device is not named as its Runner is.
    const { deviceId, runnerId } = await addMac(database, f.runnerId, "Mac mini");
    await addMac(database, f.runnerId, "MacBook Air");
    const online = new Set<RunnerId>([runnerId]);
    /** What Messages on that Mac says is in the way; `null` is a Mac that does not answer. */
    let issue: { readonly code: string; readonly kind: string } | null | undefined;
    const carrying = new Set<RunnerId>([runnerId]);
    const service = new ChannelService({
      bridgeTools: () => ({}) as never,
      channels: new ChannelStore(database),
      credentials: {} as never,
      online: (id) => online.has(id),
      relay: {
        capabilities: () => [{ provider: "imessage", transportKinds: ["computer"] }],
        connectedRunnerIds: () => [...carrying],
        isConnected: (id: RunnerId) => carrying.has(id),
        request: async (_id: RunnerId, operation: string) => {
          if (operation === "connection.inspect" && issue === null)
            throw new Error("Messaging service did not answer in time");
          if (operation === "connection.inspect" && issue)
            return {
              capabilities: [],
              identity: null,
              issues: [{ ...issue, message: "The Mac's own words.", missing: [] }],
              ready: false,
            };
          return operation === "connection.inspect"
            ? {
                capabilities: ["messages.receive", "messages.send"],
                identity: {
                  accountDisplayName: "bot@example.com",
                  connectionDisplayName: "iMessage · bot@example.com",
                  externalAccountId: "bot@example.com",
                  externalIdentityId: "bot@example.com",
                  handle: "bot@example.com",
                  metadata: {},
                },
                issues: [],
                ready: true,
              }
            : {};
        },
        supports: () => carrying.size > 0,
      } as never,
      store,
    });
    const computers = async () => (await service.dashboard(f.userId)).computers;
    const missing = async () => (await computers()).map((computer) => computer.missing);
    const create = () =>
      service.createComputerConnection({ createdBy: f.userId, provider: "imessage", runnerId });
    const setRule = async (change: AccessChange) => {
      const idempotencyKey = randomUUID();
      await setAccessRule(
        database,
        { type: "access.set", change, idempotencyKey },
        {
          ownerUserId: f.userId,
          identity: {
            type: "access.set",
            idempotencyKey,
            request: { change },
            requestedBy: f.userId,
            authoritySource: { kind: "person" },
          },
        },
      );
    };
    const allows = (permissions: Readonly<Record<string, string>>) =>
      database
        .updateTable("devices")
        .set({
          facts: sql`${JSON.stringify({ permissions: {}, plugins: { [bundleId]: permissions } })}::jsonb`,
        })
        .where("id", "=", deviceId)
        .execute();
    const needsApp = {
      code: "forbidden",
      message: "iMessage needs its app on that computer turned on, allowed to read and send.",
    };
    try {
      // Without the plugin no Mac is listed, and iMessage can still be opened to say so.
      expect(await computers()).toEqual([]);
      await expect(create()).rejects.toMatchObject(needsApp);

      const { pluginId } = await installMacPlugin(database, {
        owner: f.userId,
        deviceId,
        name: "Messages",
        bundleId,
        catalogId: "apple-messages",
        permissions: ["full-disk-access", "contacts", "automation"],
      });
      // Its app never said what macOS allows it.
      expect(await missing()).toEqual(["permissions"]);
      await expect(create()).rejects.toMatchObject({
        code: "forbidden",
        message: "iMessage needs its app on that computer allowed in macOS.",
      });
      await allows({ "full-disk-access": "granted", contacts: "denied", automation: "denied" });
      expect(await missing()).toEqual(["permissions"]);
      // Contacts only names people: a chat goes without them.
      await allows({ "full-disk-access": "granted", contacts: "denied", automation: "granted" });
      const mini = { provider: "imessage", runnerId, name: "Mac mini", pluginId };
      expect(await computers()).toEqual([{ ...mini, missing: null }]);

      const there = { kind: "plugin", pluginId, source: { kind: "device", deviceId } } as const;
      await setRule({ ...there, rule: "refuse" });
      expect(await missing()).toEqual(["off"]);
      await expect(create()).rejects.toMatchObject(needsApp);
      await setRule({ ...there, rule: "allow", tools: { kind: "readOnly" } });
      expect(await missing()).toEqual(["read-only"]);
      await expect(create()).rejects.toMatchObject(needsApp);
      await setRule({ ...there, rule: "ask", tools: { kind: "all" } });
      expect(await missing()).toEqual([null]);
      await setRule({ kind: "device", deviceId, access: "none" });
      expect(await missing()).toEqual(["off"]);
      await expect(create()).rejects.toMatchObject(needsApp);
      await setRule({ kind: "device", deviceId, access: "allow" });

      // Back, but its messaging service is not, and then not there at all.
      carrying.clear();
      expect(await missing()).toEqual(["starting"]);
      await expect(create()).rejects.toMatchObject({ code: "conflict", retryable: true });
      online.clear();
      expect(await missing()).toEqual(["offline"]);
      await expect(create()).rejects.toMatchObject({ code: "conflict", retryable: true });
      online.add(runnerId);
      carrying.add(runnerId);

      expect(await missing()).toEqual([null]);
      // What only Messages itself can say, each by a reason the page has words for.
      for (const [said, refusal] of [
        [
          { code: "imessage.signed_out", kind: "configuration" },
          { code: "bad_request", reason: "messages-signed-out" },
        ],
        [
          { code: "imessage.permission", kind: "permissions" },
          { code: "bad_request", reason: "messages-permission" },
        ],
        [
          { code: "imessage.unavailable", kind: "transport" },
          { code: "bad_request", reason: "messages-unreachable" },
        ],
        [null, { code: "conflict", reason: "messages-unreachable" }],
      ] as const) {
        issue = said;
        await expect(create()).rejects.toMatchObject(refusal);
      }
      issue = undefined;
      const { connection } = await create();
      expect(
        await database
          .selectFrom("channelConnections")
          .select(["runnerId", "transportKind"])
          .where("id", "=", connection.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ runnerId, transportKind: "computer" });
    } finally {
      await service.close();
    }
  });
});
