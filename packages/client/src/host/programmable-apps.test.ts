import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { mockLinkedInRoomAppId } from "../mock/mock-programmable-apps.js";
import { AppsList } from "./apps.js";

describe("programmable apps client & mock", () => {
  it("lists and rolls back static versions, with KV and no Home tools on an unbound app", async () => {
    const client = new MockHostClient();
    expect(client.getSnapshot().programmableAppsAvailable).toBe(true);

    const apps = await client.listApps();
    const room = apps.find((entry) => entry.appId === mockLinkedInRoomAppId);
    expect(room).toBeDefined();
    expect(room?.version).toBe(2);
    expect(room).not.toHaveProperty("apiGrant");

    const versions = await client.listAppVersions(mockLinkedInRoomAppId);
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    expect(versions[0]?.active).toBe(true);

    // KV works while API access is off; tasks.list is refused
    await client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", {
      method: "kv.set",
      params: { key: "room:notes", value: "Stay crisp." },
    });
    expect(
      await client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", {
        method: "kv.get",
        params: { key: "room:notes" },
      }),
    ).toMatchObject({ entry: { key: "room:notes", value: "Stay crisp." } });
    await expect(
      client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", { method: "tasks.list" }),
    ).rejects.toMatchObject({ code: "not_found" });

    const rolled = await client.rollbackApp(mockLinkedInRoomAppId, 1);
    expect(rolled.version).toBe(1);
    expect(rolled.latestVersion).toBe(2);
    expect(rolled).not.toHaveProperty("apiGrant");
    await expect(
      client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", { method: "tasks.list" }),
    ).rejects.toMatchObject({ code: "not_found" });

    expect(client.rpc).not.toHaveProperty("apps.surfaces.list");
    expect(client.rpc).not.toHaveProperty("apps.surface.bind");
    expect(client.rpc).not.toHaveProperty("apps.surface.reset");

    expect(client.rpc).not.toHaveProperty("apps.api.grant");
    expect(client.rpc).not.toHaveProperty("apps.api.revoke");
    expect(
      await client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", { method: "tools.list" }),
    ).toEqual({ tools: [] });

    // Static app preview renders prepared HTML with mockBridge enabled
    const view = await client.viewApp(mockLinkedInRoomAppId, "dark");
    expect(view.title).toBe("LinkedIn Room");
    expect(view.url.startsWith("data:text/html;charset=utf-8,")).toBe(true);

    client.dispose();
  });

  it("wires version rollback through AppsList", async () => {
    const client = new MockHostClient();
    const list = new AppsList({
      client,
      revision: () => client.getSnapshot().appsRevision,
      subscribe: (listener) => client.subscribe(listener),
    });
    const unsub = list.subscribe(() => undefined);
    try {
      await list.reload();
      expect(await list.rollback(mockLinkedInRoomAppId, 1)).toBe(true);
      await list.reload();
      expect(list.state.apps?.find((a) => a.appId === mockLinkedInRoomAppId)?.version).toBe(1);
    } finally {
      unsub();
      client.dispose();
    }
  });
});
