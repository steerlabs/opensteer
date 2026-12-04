import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { mockLinkedInRoomAppId } from "../mock/mock-programmable-apps.js";
import { AppsList } from "./apps.js";

describe("programmable apps client & mock", () => {
  it("lists versions, grants/revokes API access, rolls back static versions, and binds/resets UI surfaces", async () => {
    const client = new MockHostClient();
    expect(client.getSnapshot().programmableAppsAvailable).toBe(true);

    const apps = await client.listApps();
    const room = apps.find((entry) => entry.appId === mockLinkedInRoomAppId);
    expect(room).toBeDefined();
    expect(room?.version).toBe(2);
    expect(room?.apiGrant).toEqual({ access: "none", approvedVersion: null, stale: false });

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
    ).rejects.toMatchObject({ code: "forbidden", reason: "app-api-not-granted" });

    // Grant read access on v2 -> tasks.list works
    const granted = await client.grantAppApiAccess(mockLinkedInRoomAppId, 2, "read");
    expect(granted.apiGrant).toEqual({ access: "read", approvedVersion: 2, stale: false });
    const listedTasks = (await client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", {
      method: "tasks.list",
    })) as { tasks: unknown[] };
    expect(listedTasks.tasks.length).toBeGreaterThan(0);

    // Roll back to v1 -> grant on v2 is stale until v1 is approved
    const rolled = await client.rollbackApp(mockLinkedInRoomAppId, 1);
    expect(rolled.version).toBe(1);
    expect(rolled.latestVersion).toBe(2);
    expect(rolled.apiGrant).toEqual({ access: "none", approvedVersion: 2, stale: true });
    await expect(
      client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", { method: "tasks.list" }),
    ).rejects.toMatchObject({ code: "forbidden", reason: "app-api-approval-stale" });

    // Bind Home & Sidebar surfaces, then reset Home
    const afterHome = await client.bindUiSurface("home", mockLinkedInRoomAppId);
    expect(afterHome).toEqual([
      expect.objectContaining({ slot: "home", appId: mockLinkedInRoomAppId }),
    ]);
    const afterSidebar = await client.bindUiSurface("sidebar", mockLinkedInRoomAppId);
    expect(afterSidebar).toHaveLength(2);
    const afterReset = await client.resetUiSurface("home");
    expect(afterReset.map((s) => s.slot)).toEqual(["sidebar"]);

    // Revoke all API access
    const revoked = await client.revokeAppApiAccess(mockLinkedInRoomAppId);
    expect(revoked.apiGrant).toEqual({ access: "none", approvedVersion: null, stale: false });

    // Static app preview renders prepared HTML with mockBridge enabled
    const view = await client.viewApp(mockLinkedInRoomAppId, "dark");
    expect(view.title).toBe("LinkedIn Room");
    expect(view.url.startsWith("data:text/html;charset=utf-8,")).toBe(true);

    // Server apps refuse API grants and UI surface binding
    const serverApp = apps.find((entry) => entry.kind === "server")!;
    await expect(client.grantAppApiAccess(serverApp.appId, 1, "read")).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(client.bindUiSurface("home", serverApp.appId)).rejects.toMatchObject({
      code: "conflict",
    });

    client.dispose();
  });

  it("wires grantApiAccess, revokeApiAccess, and rollback through AppsList", async () => {
    const client = new MockHostClient();
    const list = new AppsList({
      client,
      revision: () => client.getSnapshot().appsRevision,
      subscribe: (listener) => client.subscribe(listener),
    });
    const unsub = list.subscribe(() => undefined);
    try {
      await list.reload();
      expect(await list.grantApiAccess(mockLinkedInRoomAppId, 2, "read")).toBe(true);
      await list.reload();
      expect(
        list.state.apps?.find((a) => a.appId === mockLinkedInRoomAppId)?.apiGrant?.access,
      ).toBe("read");
      expect(await list.rollback(mockLinkedInRoomAppId, 1)).toBe(true);
      await list.reload();
      expect(list.state.apps?.find((a) => a.appId === mockLinkedInRoomAppId)?.version).toBe(1);
      expect(await list.revokeApiAccess(mockLinkedInRoomAppId)).toBe(true);
    } finally {
      unsub();
      client.dispose();
    }
  });
});
