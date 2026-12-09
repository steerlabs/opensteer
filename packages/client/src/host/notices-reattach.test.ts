import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { pluginsList } from "../react/use-tabs.js";
import { connectedAgentsClient } from "./connected-agents.js";
import { HttpHostClient } from "./host-session-client.js";
import { onPluginData, pluginDataVersion } from "./plugin-data.js";
import { schedulesClient } from "./schedules.js";

/*
 * The Host's notices are not replayed. A list a notice keeps current is read again after the
 * client reattaches, once per mounted reader, and not at all when nothing shows it.
 */

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
});

const lists = ["plugins.installed.list", "triggers.list", "connections.list"] as const;

async function harness() {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const reads = new Map<string, number>(lists.map((name) => [name, 0]));
  const pluginFilters: unknown[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    reconnectBaseDelayMs: 0,
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const name = url.pathname.split("/").at(-1)!;
      if (reads.has(name)) reads.set(name, reads.get(name)! + 1);
      if (name === "plugins.installed.list") {
        const raw = url.searchParams.get("input");
        pluginFilters.push(raw ? JSON.parse(raw) : {});
      }
      return host.fetch(input, init);
    },
    webSocketFactory: host.connect,
  });
  disposals.push(() => {
    client.dispose();
    host.dispose();
  });
  await client.load();
  const counts = () => Object.fromEntries(reads);
  /** The socket drops and the client attaches again; a change meanwhile was announced to nobody. */
  const reattach = async () => {
    const before = [...host.sockets];
    for (const socket of host.sockets) socket.close();
    await vi.waitFor(() => {
      expect([...host.sockets].some((socket) => !before.includes(socket))).toBe(true);
      expect(client.getSnapshot().connection).toBe("connected");
    });
  };
  // Anything the reattach started is asked before these round trips answer.
  const settle = async () => {
    for (let index = 0; index < 5; index++) await client.rpc["auth.config"]({});
  };
  return { client, host, counts, pluginFilters, reattach, settle };
}

it("reads nothing again on a reattach when no list is shown", async () => {
  const { counts, reattach, settle } = await harness();
  await reattach();
  await settle();
  expect(counts()).toEqual({
    "plugins.installed.list": 0,
    "triggers.list": 0,
    "connections.list": 0,
  });
});

it("reads each shown list once per reattach: plugins, schedules and connected agents", async () => {
  const { client, counts, reattach, settle } = await harness();
  disposals.push(pluginsList(client, { hasPage: true }).subscribe(() => undefined));
  disposals.push(schedulesClient(client).list.subscribe(() => undefined));
  disposals.push(connectedAgentsClient(client).read.subscribe(() => undefined));
  await vi.waitFor(() =>
    expect(counts()).toEqual({
      "plugins.installed.list": 1,
      "triggers.list": 1,
      "connections.list": 1,
    }),
  );
  await reattach();
  await vi.waitFor(() =>
    expect(counts()).toEqual({
      "plugins.installed.list": 2,
      "triggers.list": 2,
      "connections.list": 2,
    }),
  );
  await settle();
  expect(counts()).toEqual({
    "plugins.installed.list": 2,
    "triggers.list": 2,
    "connections.list": 2,
  });
});

it("rereads mounted filtered plugin lists on host.plugins-changed notices and forwards their filters", async () => {
  const { client, host, counts, pluginFilters, reattach } = await harness();
  const pages = pluginsList(client, { hasPage: true, query: "  sync " });
  disposals.push(pages.subscribe(() => undefined));
  await vi.waitFor(() =>
    expect(pages.state.plugins?.map((plugin) => plugin.name)).toEqual(["Inventory sync"]),
  );
  expect(counts()["plugins.installed.list"]).toBe(1);
  expect(pluginFilters).toEqual([{ hasPage: true, query: "sync" }]);

  const [socket] = host.sockets;
  socket!.deliver({
    type: "host.plugins-changed",
    pluginIds: [pages.state.plugins![0]!.id],
    viewPluginIds: [],
  } as never);
  await vi.waitFor(() => expect(counts()["plugins.installed.list"]).toBe(2));
  expect(pluginFilters).toEqual([
    { hasPage: true, query: "sync" },
    { hasPage: true, query: "sync" },
  ]);

  await reattach();
  await vi.waitFor(() => expect(counts()["plugins.installed.list"]).toBe(3));
});

it("moves only the plugin's data version on a data notice, and again on reattach", async () => {
  const { client, host, counts, reattach } = await harness();
  const pages = pluginsList(client, {});
  disposals.push(pages.subscribe(() => undefined));
  await vi.waitFor(() => expect(counts()["plugins.installed.list"]).toBe(1));
  const before = client.getSnapshot();
  const told: string[] = [];
  disposals.push(onPluginData(client, "app_data", () => told.push("app_data")));
  disposals.push(onPluginData(client, "app_other", () => told.push("app_other")));

  const [socket] = host.sockets;
  for (let index = 0; index < 3; index++)
    socket!.deliver({ type: "host.plugins-changed", dataPluginIds: ["app_data"] } as never);
  await vi.waitFor(() => expect(client.getSnapshot().pluginDataVersions?.app_data).toBe(3));
  const after = client.getSnapshot();
  expect(after.pluginsRevision).toBe(before.pluginsRevision);
  expect(after.pluginsResyncRevision).toBe(before.pluginsResyncRevision);
  expect(after.pluginRecordVersions).toEqual(before.pluginRecordVersions);
  expect(after.pluginViewVersions).toEqual(before.pluginViewVersions);
  expect(told).toEqual(["app_data", "app_data", "app_data"]);
  expect(pluginDataVersion(after, "app_data")).toBe(pluginDataVersion(before, "app_data") + 3);
  expect(counts()["plugins.installed.list"]).toBe(1);

  await reattach();
  await vi.waitFor(() => expect(told.filter((id) => id === "app_other")).toEqual(["app_other"]));
  expect(told.filter((id) => id === "app_data")).toHaveLength(4);
});
