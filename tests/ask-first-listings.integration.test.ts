import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AgentGrant } from "../packages/core/src/index.js";
import { opensteer_plugin_list } from "../packages/agent-tools/src/tools/index.js";
import { callMcpTool } from "../apps/host/src/mcp/call-tool.test-support.js";
import { chooseAccess, macAppTarget } from "../apps/host/src/mcp/device-things.test-support.js";
import { pluginAsksFirst } from "../apps/host/src/plugins/plugin-decision.js";
import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";
import { connectPluginMac } from "../apps/host/src/runtime/plugin-mac.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  resetMachineAccessDatabase,
  startMachineAccessWireHost,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;

const rules = { Allowed: "allow", Asking: "ask", Refused: "refuse", Outside: "allow" } as const;
type Name = keyof typeof rules;
const names = Object.keys(rules) as Name[];

/**
 * "Ask first" promises that the first call asks. An agent can only make that call if every listing
 * shows the plugin, with the one note that says so. What the person refused, or a grant leaves out,
 * is in none of them.
 */
integration("what asks first, in every listing an agent reads", () => {
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
  }, 120_000);
  afterAll(async () => database?.drop(), 120_000);
  beforeEach(async () => resetMachineAccessDatabase(database!.url));
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
  }, 60_000);
  const keep = <T extends { close(): Promise<void> }>(value: T): T => {
    closers.unshift(() => value.close());
    return value;
  };

  async function world() {
    const registry = keep(await pluginFixtureRegistry(undefined, pluginFixtureFiles(1)));
    const host = keep(
      await startMachineAccessWireHost(database!.url, {
        remoteAccess: true,
        manualRunner: true,
        pluginCatalog: { url: `${registry.origin}/catalog` },
        pluginEngine: {
          npmRegistry: registry.origin,
          selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
        },
      }),
    );
    const caller = keep(
      await connectCallerMachine(host, {
        name: "Caller",
        token: host.hostingRunnerEnrollmentToken,
      }),
    );
    const mac = keep(await connectPluginMac(host));
    const choose = (change: Parameters<typeof chooseAccess>[2]) =>
      chooseAccess(host.store.database, host.ownerId, change);
    const plugins = {} as Record<Name, string>;
    for (const name of names) {
      // The catalog has one entry here: the plugin that asks first came from it.
      const { pluginId } = await mac.install({
        name,
        ...(name === "Asking" ? { catalogId: "fixture" } : {}),
      });
      plugins[name] = pluginId;
      await choose({
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId: mac.deviceId },
        rule: rules[name],
      });
    }
    const selected: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [
        ...names
          .filter((name) => name !== "Outside")
          .map((name) => ({
            kind: "plugin" as const,
            target: { kind: "installed" as const, pluginId: plugins[name] },
            access: "read-write" as const,
          })),
        {
          ...macAppTarget(mac.deviceId, "com.apple.notes", "Notes"),
          access: "read-write" as const,
        },
      ],
    };
    return { host, caller, mac, plugins, choose, selected };
  }

  it("lists it to the person's own task, and to nobody what is refused", async () => {
    const { host, caller, plugins } = await world();
    const run = await dispatchCallerRun(host, caller, { key: "listings", title: "Plan" });
    closers.unshift(() => run.complete());
    const call = async (name: string, args: Record<string, unknown>) =>
      (await callMcpTool(host.origin, run.toolsToken, name, args)).structuredContent;
    const page = opensteer_plugin_list.output.parse(await call("opensteer_plugin_list", {}));
    expect(page.plugins.map(({ name }) => name).sort()).toEqual(["Allowed", "Asking", "Outside"]);
    for (const plugin of page.plugins)
      expect(plugin, plugin.name).toMatchObject({
        status: "active",
        toolCount: 2,
        ...(plugin.name === "Asking" ? { blocked: pluginAsksFirst } : {}),
      });
    expect(page.plugins.find(({ name }) => name === "Allowed")).not.toHaveProperty("blocked");
    // Which catalog plugins are installed does not depend on their rule.
    expect(await call("opensteer_plugin_catalog", { search: "fixture" })).toMatchObject({
      items: [{ id: "fixture", pluginId: plugins.Asking }],
    });
  });

  it.each(["everything", "selected"] as const)(
    "discovers it and its tools for a connected agent given %s, and calling one asks",
    async (scope) => {
      const { host, mac, plugins, choose, selected } = await world();
      const agent = keep(
        await connectAgent(host, scope === "everything" ? { scope: "everything" } : selected),
      );
      type Item = {
        readonly id: string;
        readonly name: string;
        readonly kind: string;
        readonly reachable?: boolean;
        readonly blocked?: object;
        readonly use: { readonly tool: string };
      };
      const discover = async (args: Record<string, unknown> = {}) =>
        (await agent.call("discover", args)).structuredContent as {
          readonly items: readonly Item[];
          readonly error?: { readonly code: string };
        };
      const shown = (await discover()).items.filter(({ kind }) => kind === "plugin");
      expect(shown.map(({ name }) => name).sort()).toEqual(
        scope === "everything" ? ["Allowed", "Asking", "Outside"] : ["Allowed", "Asking"],
      );
      const toolsOf = async (name: Name) =>
        (await discover({ id: shown.find((item) => item.name === name)!.id })).items;
      expect(shown.find(({ name }) => name === "Asking")).toMatchObject({
        reachable: true,
        blocked: pluginAsksFirst,
      });
      for (const [name, note] of [
        ["Allowed", undefined],
        ["Asking", pluginAsksFirst],
      ] as const) {
        const tools = await toolsOf(name);
        expect(tools, name).toHaveLength(2);
        for (const tool of tools) {
          expect(tool.use.tool, tool.name).toBe("plugin_call");
          expect(tool.blocked, tool.name).toEqual(note);
        }
      }
      expect(
        (await agent.call("opensteer_plugin_catalog", { search: "fixture" })).structuredContent,
      ).toMatchObject({
        items: [{ id: "fixture", ...(scope === "everything" ? { pluginId: plugins.Asking } : {}) }],
      });

      // The promise the note makes: the call asks the person, and runs once they allow it.
      const list = (await toolsOf("Asking")).find(({ name }) => name.endsWith("list_events"))!;
      const args = { calls: { path: list.id, input: {} } };
      const pending = (await agent.call("plugin_call", args)).structuredContent;
      expect(pending).toMatchObject({
        status: "pending",
        phase: "access",
        operationId: expect.any(String),
      });
      expect(
        (await host.store.requests.waitingOnUserPage({ userId: host.ownerId, limit: 10 })).requests,
      ).toHaveLength(1);
      expect(mac.calls).toEqual([]);
      await choose({
        kind: "plugin",
        pluginId: plugins.Asking,
        source: { kind: "device", deviceId: mac.deviceId },
        rule: "allow",
      });
      const called = await agent.call("plugin_call", {
        ...args,
        operationId: pending!.operationId,
      });
      expect(called.structuredContent).toMatchObject({ status: "completed" });
      expect(mac.calls).toHaveLength(1);
    },
  );

  it("lists each copy of a plugin on several Macs by itself, and calls the one its path names", async () => {
    const { host, caller, mac, plugins, choose } = await world();
    const pluginId = plugins.Allowed;
    const office = keep(await connectPluginMac(host, { name: "Office Mac" }));
    const hidden = keep(await connectPluginMac(host, { name: "Hidden Mac" }));
    for (const [added, rule] of [
      [office, "ask"],
      [hidden, "allow"],
    ] as const) {
      await added.add(pluginId, "Allowed");
      const source = { kind: "device" as const, deviceId: added.deviceId };
      await choose({ kind: "plugin", pluginId, source, rule });
    }
    const target = (deviceId: typeof mac.deviceId) => ({
      kind: "installed" as const,
      pluginId,
      deviceId,
    });
    const agent = keep(
      await connectAgent(host, {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "plugin", target: target(mac.deviceId), access: "read" },
          { kind: "plugin", target: target(office.deviceId), access: "read-write" },
        ],
      }),
    );
    type Item = {
      readonly id: string;
      readonly computer?: string;
      readonly computerId?: string;
      readonly blocked?: object;
    };
    const discover = async (args: Record<string, unknown> = {}) =>
      (await agent.call("discover", args)).structuredContent as {
        readonly item?: Item;
        readonly items: readonly Item[];
      };
    const { items } = await discover();
    expect(items).toHaveLength(2);
    const at = (name: string) => items.find(({ computer }) => computer === name)!;
    expect(at("Studio Mac")).toMatchObject({ access: "read-only", reachable: true });
    expect(at("Studio Mac")).not.toHaveProperty("blocked");
    expect(at("Office Mac")).toMatchObject({ access: "read-write", blocked: pluginAsksFirst });
    const details = [];
    for (const [name, place, tools] of [
      ["Studio Mac", mac, 1],
      ["Office Mac", office, 2],
    ] as const) {
      const detail = await discover({ id: at(name).id });
      expect(detail.item).toMatchObject({ pluginId, computerId: place.deviceId });
      expect(detail.items, name).toHaveLength(tools);
      for (const tool of detail.items) expect(tool.id.startsWith(`${at(name).id}.`)).toBe(true);
      details.push(detail);
    }
    const told = JSON.stringify([items, details]);
    for (const trace of [hidden.deviceId, "Hidden Mac", "hidden-mac"])
      expect(told).not.toContain(trace);
    const [list] = details[0]!.items;
    const called = await agent.call("plugin_call", { calls: { path: list!.id, input: {} } });
    expect(called.structuredContent).toMatchObject({ status: "completed" });
    expect([mac, office, hidden].map(({ calls }) => calls.length)).toEqual([1, 0, 0]);

    // The person's own task finds all three, and searches each by the path it was listed with.
    const run = await dispatchCallerRun(host, caller, { key: "copies", title: "Plan" });
    closers.unshift(() => run.complete());
    const call = async (name: string, args: Record<string, unknown>) =>
      (await callMcpTool(host.origin, run.toolsToken, name, args)).structuredContent;
    const page = opensteer_plugin_list.output.parse(await call("opensteer_plugin_list", {}));
    const copies = page.plugins.find(({ id }) => id === pluginId)!.server!.installations;
    expect(copies.map(({ name }) => name).sort()).toEqual([
      "Hidden Mac",
      "Office Mac",
      "Studio Mac",
    ]);
    expect(copies.filter(({ blocked }) => blocked)).toMatchObject([
      { name: "Office Mac", deviceId: office.deviceId, blocked: pluginAsksFirst },
    ]);
    for (const { name, slug } of copies) {
      const found = await call("plugin_search", { namespace: slug });
      expect(found, name).toMatchObject({ items: [{}, {}] });
    }
  });

  it("keeps the device page of an app that asks first, and drops it once the app is refused", async () => {
    const { host, mac, choose, selected } = await world();
    const agent = keep(await connectAgent(host, selected));
    const devices = async () =>
      (
        (await agent.call("opensteer_state", { area: "devices" })).structuredContent as {
          readonly view: { readonly machines: readonly { readonly id: string }[] };
        }
      ).view.machines.map(({ id }) => id);
    const app = { bundleId: "com.apple.notes", displayName: "Notes", teamId: null };
    for (const [rule, page] of [
      ["allow", [mac.deviceId]],
      ["ask", [mac.deviceId]],
      ["refuse", []],
    ] as const) {
      await choose({ kind: "app", deviceId: mac.deviceId, app, rule });
      expect(await devices(), rule).toEqual(page);
    }
  });
});
