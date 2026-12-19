import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { mockLinkedInRoomAppId } from "../mock/mock-programmable-apps.js";
import { activatePluginVersion } from "../plugins/index.js";
import { PluginsList } from "./apps.js";
import { unwrapRpcResult } from "./host-session-client.js";

describe("programmable page plugins client & mock", () => {
  it("lists and activates page plugin versions, with KV and no Home tools on an unbound plugin", async () => {
    const client = new MockHostClient();
    expect(client.getSnapshot().programmableAppsAvailable).toBe(true);

    const listed = unwrapRpcResult(await client.rpc["plugins.installed.list"]({ hasPage: true }));
    const room = listed.plugins?.find((entry) => entry.id === mockLinkedInRoomAppId);
    expect(room).toBeDefined();
    expect(room?.hasPage).toBe(true);
    expect(room?.version).toBe(2);
    expect(room).not.toHaveProperty("apiGrant");

    const versions = unwrapRpcResult(
      await client.rpc["plugins.versions.list"]({ pluginId: mockLinkedInRoomAppId }),
    );
    expect(versions.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(versions.versions[0]?.active).toBe(true);

    // Private storage works without a connection.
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
      client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", {
        method: "home.tools.call",
        params: { name: "opensteer_task_list", input: {} },
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    await activatePluginVersion(client, mockLinkedInRoomAppId, 1);
    const after = unwrapRpcResult(
      await client.rpc["plugins.get"]({ pluginId: mockLinkedInRoomAppId }),
    );
    expect(after.plugin.version).toBe(1);
    expect(after.versions.find((v) => v.version === 1)?.active).toBe(true);
    expect(after.versions.find((v) => v.version === 2)?.active).toBe(false);
    await expect(
      client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", {
        method: "home.tools.call",
        params: { name: "opensteer_task_list", input: {} },
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    expect(client.rpc).not.toHaveProperty("apps.list");
    expect(client.rpc).not.toHaveProperty("apps.get");
    expect(client.rpc).not.toHaveProperty("apps.surfaces.list");
    expect(client.rpc).not.toHaveProperty("apps.surface.bind");
    expect(client.rpc).not.toHaveProperty("apps.surface.reset");
    expect(client.rpc).not.toHaveProperty("apps.api.grant");
    expect(client.rpc).not.toHaveProperty("apps.api.revoke");
    expect(client.rpc).not.toHaveProperty("plugins.local.get");
    expect(client.rpc).not.toHaveProperty("integration.server.secrets.list");
    expect(
      await client.handleAppBridgeMock(mockLinkedInRoomAppId, "rpc", { method: "home.tools.list" }),
    ).toEqual({ tools: [] });

    // Static page plugin preview renders prepared HTML with mockBridge enabled
    const view = await client.viewPluginPage(mockLinkedInRoomAppId, "dark");
    expect(view.title).toBe("LinkedIn Room");
    expect(view.url.startsWith("data:text/html;charset=utf-8,")).toBe(true);

    client.dispose();
  });

  it("wires version activation and unified list refresh through PluginsList", async () => {
    const client = new MockHostClient();
    const list = new PluginsList({
      client,
      filter: { hasPage: true },
      revision: () => client.getSnapshot().pluginsRevision,
      subscribe: (listener) => client.subscribe(listener),
    });
    const unsub = list.subscribe(() => undefined);
    try {
      await list.reload();
      await activatePluginVersion(client, mockLinkedInRoomAppId, 1);
      await list.reload();
      expect(list.state.plugins?.find((p) => p.id === mockLinkedInRoomAppId)?.version).toBe(1);
    } finally {
      unsub();
      client.dispose();
    }
  });

  it("supports unified catalogue filtering, rename, server, secrets, share, and hosted commands on the mock Host", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    try {
      const pageOnly = unwrapRpcResult(
        await client.rpc["plugins.installed.list"]({ hasPage: true }),
      );
      expect(pageOnly.plugins?.every((plugin) => plugin.hasPage)).toBe(true);
      expect(pageOnly.plugins?.some((plugin) => plugin.id === "plg_notes_search")).toBe(false);

      const all = unwrapRpcResult(await client.rpc["plugins.installed.list"]({}));
      const notes = all.plugins?.find((plugin) => plugin.id === "plg_notes_search");
      expect(notes).toBeDefined();
      expect(notes?.hasPage).toBe(false);
      expect(notes?.server?.installations?.[0]?.state).toBe("running");

      // Rename updates record without bumping page view version.
      const beforeRenameView =
        client.getSnapshot().pluginViewVersions?.[mockLinkedInRoomAppId] ?? 0;
      const beforeRenameRecord =
        client.getSnapshot().pluginRecordVersions?.[mockLinkedInRoomAppId] ?? 0;
      await client.dispatch({
        type: "plugins.rename",
        pluginId: mockLinkedInRoomAppId,
        name: "LinkedIn HQ",
        idempotencyKey: "test-rename",
      });
      expect(client.getSnapshot().pluginRecordVersions?.[mockLinkedInRoomAppId]).toBe(
        beforeRenameRecord + 1,
      );
      expect(client.getSnapshot().pluginViewVersions?.[mockLinkedInRoomAppId] ?? 0).toBe(
        beforeRenameView,
      );

      // Share grant never returns the link in the command result; plugins.get carries it.
      const granted = await client.dispatch({
        type: "plugins.share.grant",
        pluginId: mockLinkedInRoomAppId,
        kind: "link",
        idempotencyKey: "test-share-grant",
      });
      expect(granted).not.toHaveProperty("link");
      const sharedDetail = unwrapRpcResult(
        await client.rpc["plugins.get"]({ pluginId: mockLinkedInRoomAppId }),
      );
      expect(sharedDetail.plugin.name).toBe("LinkedIn HQ");
      expect(sharedDetail.share?.entries).toHaveLength(1);
      await client.dispatch({
        type: "plugins.share.revoke",
        pluginId: mockLinkedInRoomAppId,
        accessId: sharedDetail.share!.entries[0]!.accessId,
        idempotencyKey: "test-share-revoke",
      });
      expect(
        unwrapRpcResult(await client.rpc["plugins.get"]({ pluginId: mockLinkedInRoomAppId })).share
          ?.entries,
      ).toEqual([]);

      // Server secrets read & write.
      const beforeSecrets = unwrapRpcResult(
        await client.rpc["plugins.server.secrets.list"]({ pluginId: "plg_notes_search" }),
      );
      expect(beforeSecrets.secrets.length).toBeGreaterThan(0);
      await client.dispatch({
        type: "plugins.server.secrets.set",
        pluginId: "plg_notes_search",
        secrets: { [beforeSecrets.secrets[0]!.name]: "secret-123" },
        idempotencyKey: "test-secrets-set",
      });
      const afterSecrets = unwrapRpcResult(
        await client.rpc["plugins.server.secrets.list"]({ pluginId: "plg_notes_search" }),
      );
      expect(afterSecrets.secrets[0]?.stored).toBe(true);

      // Server stop & start bump viewPluginIds too.
      const ferryId = pageOnly.plugins!.find((plugin) => plugin.server !== null)!.id;
      const beforeStopView = client.getSnapshot().pluginViewVersions?.[ferryId] ?? 0;
      await client.dispatch({
        type: "plugins.server.stop",
        pluginId: ferryId,
        idempotencyKey: "test-stop",
      });
      expect(client.getSnapshot().pluginViewVersions?.[ferryId]).toBe(beforeStopView + 1);
      expect(
        unwrapRpcResult(await client.rpc["plugins.get"]({ pluginId: ferryId })).server
          ?.installations?.[0]?.state,
      ).toBe("stopped");
      await client.dispatch({
        type: "plugins.server.start",
        pluginId: ferryId,
        idempotencyKey: "test-start",
      });
      expect(
        unwrapRpcResult(await client.rpc["plugins.get"]({ pluginId: ferryId })).server
          ?.installations?.[0]?.state,
      ).toBe("running");

      // Hosted deploy, logs, and remove.
      await client.dispatch({
        type: "plugins.hosted.deploy",
        pluginId: ferryId,
        idempotencyKey: "test-hosted-deploy",
      });
      const hostedDetail = unwrapRpcResult(await client.rpc["plugins.get"]({ pluginId: ferryId }));
      expect(hostedDetail.hosted?.live).not.toBeNull();
      const logs = unwrapRpcResult(await client.rpc["plugins.hosted.logs"]({ pluginId: ferryId }));
      expect(logs.logs.length).toBeGreaterThan(0);
      await client.dispatch({
        type: "plugins.hosted.remove",
        pluginId: ferryId,
        idempotencyKey: "test-hosted-remove",
      });
      expect(
        unwrapRpcResult(await client.rpc["plugins.get"]({ pluginId: ferryId })).hosted,
      ).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("filters mock plugins by hasPage and query without RPC stubbing, including after renames", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    try {
      const pageMatches = unwrapRpcResult(
        await client.rpc["plugins.installed.list"]({ hasPage: true, query: "  SYNC " }),
      );
      expect(pageMatches.plugins?.map((plugin) => plugin.name)).toEqual(["Inventory sync"]);

      const nonPageMatches = unwrapRpcResult(
        await client.rpc["plugins.installed.list"]({ hasPage: false, query: "notes" }),
      );
      expect(nonPageMatches.plugins?.map((plugin) => plugin.id)).toEqual(["plg_notes_search"]);

      // A page-bearing plugin does not show under hasPage: false, and an unmatched query returns [].
      expect(
        unwrapRpcResult(
          await client.rpc["plugins.installed.list"]({ hasPage: false, query: "sync" }),
        ).plugins,
      ).toEqual([]);
      expect(
        unwrapRpcResult(
          await client.rpc["plugins.installed.list"]({ hasPage: true, query: "no-such-plugin" }),
        ).plugins,
      ).toEqual([]);

      // PluginsList uses the mock Host's filtered RPC directly and refreshes after plugins.rename.
      const syncList = new PluginsList({
        client,
        filter: { hasPage: true, query: "  SYNC " },
        revision: () => client.getSnapshot().pluginsRevision,
        subscribe: (listener) => client.subscribe(listener),
      });
      const stockList = new PluginsList({
        client,
        filter: { hasPage: true, query: "stock" },
        revision: () => client.getSnapshot().pluginsRevision,
        subscribe: (listener) => client.subscribe(listener),
      });
      const stopSync = syncList.subscribe(() => undefined);
      const stopStock = stockList.subscribe(() => undefined);
      try {
        await syncList.reload();
        await stockList.reload();
        expect(syncList.state.plugins?.map((plugin) => plugin.name)).toEqual(["Inventory sync"]);
        expect(stockList.state.plugins).toEqual([]);

        const inventoryId = syncList.state.plugins![0]!.id;
        await client.dispatch({
          type: "plugins.rename",
          pluginId: inventoryId,
          name: "Stock tracker",
          idempotencyKey: "rename-filter-test",
        });
        await syncList.reload();
        await stockList.reload();
        expect(syncList.state.plugins).toEqual([]);
        expect(stockList.state.plugins?.map((plugin) => plugin.name)).toEqual(["Stock tracker"]);
      } finally {
        stopSync();
        stopStock();
      }
    } finally {
      client.dispose();
    }
  });
});
