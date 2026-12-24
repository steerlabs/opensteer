import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hiddenTargetMessage, type AgentGrant } from "../packages/core/src/index.js";
import { chooseAccess } from "../apps/host/src/mcp/device-things.test-support.js";
import { localNamespace, localToolPath } from "../apps/host/src/plugins/provider-names.js";
import { integrationGateway } from "../apps/host/src/runtime/computer-apps.test-support.js";
import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  resetMachineAccessDatabase,
  startMachineAccessWireHost,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";
import { connectPluginMac } from "../apps/host/src/runtime/plugin-mac.test-support.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;

type Reply = {
  readonly isError?: boolean;
  readonly structuredContent?: Record<string, unknown>;
};
type Tool = "plugin_call" | "plugin_execute";
/** Calls the path once; a program can call it twice. */
type Call = (tool: Tool, path: string, times?: 1 | 2) => Promise<Reply>;
const callers = ["a task", "a connected agent"] as const;
const calls = callers.flatMap((caller) =>
  (["plugin_call", "plugin_execute"] as const).map((tool) => ({ caller, tool })),
);

/**
 * What the person refused is in no listing, so the engine knows no such tool. The call still fails
 * as their setting, which is what the agent passes on and the task shows with a link. What an
 * agent was not given, and what was never installed, stay one and the same: not there.
 */
integration("a call to a plugin's tool that a setting refuses", () => {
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
    const given = (await mac.install({ name: "Calendar" })).pluginId;
    const outside = (await mac.install({ name: "Reminders" })).pluginId;
    const set = (
      pluginId: string,
      rule: "allow" | "refuse",
      tools: "all" | "readOnly" = "all",
    ): Promise<unknown> =>
      chooseAccess(host.store.database, host.ownerId, {
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId: mac.deviceId },
        rule,
        tools: { kind: tools },
      });
    await set(given, "allow");
    await set(outside, "allow");
    const path = (name: string, pluginId: string, tool: string) =>
      localToolPath(localNamespace(name, `app_server_${pluginId}`), tool);
    const calendar = (tool: string) => path("calendar", given, tool);
    /** One caller's calls. The connected agent holds Calendar and nothing else. */
    const start = async (kind: (typeof callers)[number]): Promise<Call> => {
      const code = (at: string, times: number) =>
        `${times === 2 ? `await ${at}({}); ` : ""}return await ${at}({});`;
      if (kind === "a task") {
        const run = await dispatchCallerRun(host, caller, { key: randomUUID(), title: "Plan" });
        closers.unshift(() => run.complete());
        const gateway = keep(await integrationGateway(run.integrationTools));
        return async (tool, at, times = 1) =>
          (await gateway.callRaw(
            tool,
            tool === "plugin_call" ? { calls: { path: at, input: {} } } : { code: code(at, times) },
          )) as Reply;
      }
      const agent = keep(
        await connectAgent(host, {
          scope: "selected",
          tasks: false,
          resources: [
            {
              kind: "plugin",
              target: { kind: "installed", pluginId: given },
              access: "read-write",
            },
          ],
        } as AgentGrant),
      );
      return (tool, at, times = 1) =>
        agent.call(
          tool,
          tool === "plugin_call"
            ? { calls: { path: at, input: {} } }
            : { namespace: at.slice(0, at.lastIndexOf(".")), code: code(at, times) },
        );
    };
    /** As the task shows it and the agent reads it: the one setting, and why. */
    const refusal = (because: "rule" | "tools") => ({
      isError: true,
      structuredContent: {
        error: {
          code: "access_denied",
          access: {
            because,
            target: {
              kind: "plugin",
              pluginId: given,
              source: { kind: "device", deviceId: mac.deviceId },
            },
          },
        },
      },
    });
    const asked = () => host.store.database.selectFrom("requests").select("id").execute();
    return { mac, given, outside, set, path, calendar, start, refusal, asked };
  }

  it.each(calls)(
    "says the plugin is set to Don't allow, before $caller starts and while it runs ($tool)",
    async ({ caller, tool }) => {
      const w = await world();
      const running = await w.start(caller);
      expect((await running(tool, w.calendar("list_events"))).isError ?? false).toBe(false);
      expect(w.mac.calls).toHaveLength(1);
      await w.set(w.given, "refuse");
      for (const call of [running, await w.start(caller)])
        for (const name of ["list_events", "create_event"])
          expect(await call(tool, w.calendar(name)), name).toMatchObject(w.refusal("rule"));
      // Only what the plugin has is the setting's to refuse.
      const absent = await running("plugin_call", w.calendar("never_there"));
      expect(JSON.stringify(absent)).not.toContain('"access"');
      expect(w.mac.calls).toHaveLength(1);
      expect(await w.asked()).toEqual([]);
    },
  );

  it.each(calls)(
    "says a tool is left out of the plugin's tools, to $caller ($tool)",
    async ({ caller, tool }) => {
      const w = await world();
      const running = await w.start(caller);
      await w.set(w.given, "allow", "readOnly");
      for (const call of [running, await w.start(caller)]) {
        const reply = await call(tool, w.calendar("create_event"));
        expect(reply).toMatchObject(w.refusal("tools"));
        expect(reply).toMatchObject({
          structuredContent: { error: { access: { tool: "create_event" } } },
        });
      }
      expect(w.mac.calls).toEqual([]);
      expect((await running(tool, w.calendar("list_events"))).isError ?? false).toBe(false);
      expect(await w.asked()).toEqual([]);
    },
  );

  it.each(callers)(
    "says it to %s whose program finds the plugin refused after its first call",
    async (caller) => {
      const w = await world();
      const call = await w.start(caller);
      w.mac.script.call = () => w.set(w.given, "refuse").then(() => ({ events: [] }));
      const reply = await call("plugin_execute", w.calendar("list_events"), 2);
      expect(reply).toMatchObject(w.refusal("rule"));
      expect(w.mac.calls).toHaveLength(1);
    },
  );

  it.each(["plugin_call", "plugin_execute"] as const)(
    "reads what a connected agent was not given exactly like what was never installed (%s)",
    async (tool) => {
      const w = await world();
      const call = await w.start("a connected agent");
      const gone = `app_${randomUUID()}`;
      const read = async (pluginId: string) =>
        JSON.stringify(await call(tool, w.path("reminders", pluginId, "list_events")));
      const never = await read(gone);
      expect(JSON.parse(never)).toMatchObject({
        isError: true,
        structuredContent: {
          error: { code: "not_found", message: hiddenTargetMessage, next: null },
        },
      });
      expect(await read(w.outside)).toBe(never);
      // Neither does the person's own setting on it: the agent has no business with that.
      await w.set(w.outside, "refuse");
      expect(await read(w.outside)).toBe(never);
      expect(w.mac.calls).toEqual([]);
    },
  );

  it("still tells the person's own task that a plugin never installed is no tool", async () => {
    const w = await world();
    const call = await w.start("a task");
    const never = w.path("calendar", `app_${randomUUID()}`, "list_events");
    for (const tool of ["plugin_call", "plugin_execute"] as const) {
      const reply = JSON.stringify(await call(tool, never));
      expect(reply, tool).toContain("UnknownTool");
      expect(reply, tool).not.toContain('"access"');
    }
  });
});
