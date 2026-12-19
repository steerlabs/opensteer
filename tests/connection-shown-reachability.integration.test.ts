import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AgentGrant } from "../packages/core/src/index.js";

import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";
import { integrationGateway } from "../apps/host/src/runtime/computer-apps.test-support.js";
import { testRpcData } from "../apps/host/src/server/test-host-api-request.js";
import { statementsSent } from "../apps/host/src/runtime/statements.test-support.js";
import {
  createMachineAccessDatabase,
  dispatchCallerRun,
  resetMachineAccessDatabase,
  waitForCondition,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";

import {
  appId,
  calendarTools,
  createConnectionShownHarness,
  day,
  dentist,
  inputOf,
  namespaceOf,
  notAnId,
  notesBundle,
  pathForms,
  retired,
  sweep,
  type Args,
  type ConnectionShownWorld as World,
  type Value,
} from "./connection-shown-sweep.test-support.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;

/**
 * Reachability, read-only settings, single-target isolation and wrong-shape refusals for what a
 * connection is shown: split from the 1,911-call not-lent sweep so these run in parallel.
 */
integration("what a connection is shown", () => {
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
  const { world, grantOf, reply, resolve } = createConnectionShownHarness(
    () => database!.url,
    keep,
  );

  /** What the Home says keeps a call from running, as a connected agent or a Run reads it. */
  const callError = (raw: unknown) => {
    const result = (raw as { structuredContent?: Record<string, unknown> }).structuredContent;
    const execution = (result?.result as { execution?: { value?: { error?: unknown } } })
      ?.execution;
    return execution?.value?.error ?? result?.error;
  };
  /** The person's own setting for an app in Plugins: On (all) or Off. */
  const setPluginAccess = (w: World, access: "all" | "off") =>
    testRpcData(
      w.host.origin,
      "commands.dispatch",
      {
        type: "plugins.access.set",
        idempotencyKey: randomUUID(),
        pluginId: `app_device_${w.calendar}`,
        access,
      },
      { headers: w.host.ownerHeaders },
    );
  const states: readonly [string, (world: World) => Promise<void>][] = [
    [
      "agents can't use the device",
      async (w) => {
        await w.host.store.database
          .updateTable("devices")
          .set({
            accessPolicy: sql`jsonb_set(access_policy, '{use}', 'false')`,
            accessPolicyRevision: sql`access_policy_revision + 1`,
          } as never)
          .where("id", "=", w.mac as never)
          .execute();
      },
    ],
    ["the device is offline", (w) => w.computer.close()],
    ["the helper is not running", (w) => w.computer.disconnectModule()],
  ];

  it.each(states)(
    "lists a data app that is lent but cannot be reached (%s) with its call's reason, to a connected agent and a Run, asking no one",
    async (state, change) => {
      const w = await world();
      // A supervised connected agent holding Calendar, and a supervised Run of the person's own
      // agents whose task was given it.
      const agent = keep(
        await connectAgent(
          w.host,
          grantOf(w.profileId, { calendar: w.calendar }),
          "approval-required",
        ),
      );
      const first = await dispatchCallerRun(w.host, w.caller, { key: "calendar", title: "Plan" });
      await first.complete();
      await w.host.store.updateThreadAccessMode({
        threadId: first.threadId,
        requestedBy: w.host.ownerId,
        accessMode: "approval-required",
      });
      const run = await dispatchCallerRun(w.host, w.caller, {
        key: "calendar-supervised",
        title: "Plan",
        threadId: first.threadId,
      });
      closers.unshift(() => run.complete());
      const gateway = keep(await integrationGateway(run.integrationTools));
      const namespace = `tools[${JSON.stringify(namespaceOf(w.calendar))}]`;
      const path = (tool: string) => pathForms(namespaceOf(w.calendar), tool)[0]!;
      /** Each tool's reason, as the listing says it and as its call says it. */
      const reasons = async () => {
        const page = (await agent.call("discover", { id: namespace })).structuredContent as {
          items?: { id: string; blocked?: unknown }[];
        };
        const search = (await gateway.call("plugin_search", { query: "calendar" })) as {
          items: { path: string; blocked?: unknown }[];
          namespaces: { blocked?: unknown }[];
        };
        const appBlocked = search.namespaces.find(({ blocked }) => blocked)?.blocked;
        return Promise.all(
          calendarTools.map(async (tool) => ({
            tool,
            connection: {
              listed: page.items?.find(({ id }) => id === path(tool))?.blocked,
              called: callError(
                await agent.call("plugin_call", {
                  calls: { path: path(tool), input: inputOf(tool) },
                }),
              ),
            },
            run: {
              listed: search.items.find((item) => item.path === path(tool))?.blocked ?? appBlocked,
              called: callError(
                await gateway.callRaw("plugin_call", {
                  calls: { path: path(tool), input: inputOf(tool) },
                }),
              ),
            },
          })),
        );
      };
      await change(w);
      let last: unknown;
      await waitForCondition(async () => {
        const seen = await reasons();
        last = seen;
        return seen.every(({ connection, run }) => connection.listed && run.listed);
      }).catch((error: unknown) => {
        throw new Error(`${String(error)}: ${JSON.stringify(last)}`);
      });
      for (const { tool, connection, run } of await reasons()) {
        for (const { listed, called } of [connection, run]) {
          const denial =
            state === "agents can't use the device"
              ? {
                  ...(listed as object),
                  access: {
                    because: "rule",
                    tool,
                    target: {
                      kind: "plugin",
                      pluginId: "apple-calendar",
                      source: { kind: "device", deviceId: w.mac },
                    },
                  },
                }
              : listed;
          expect(called, `${tool}: ${JSON.stringify({ listed, called })}`).toEqual(denial);
        }
      }
      expect(w.helper.invocations).toEqual([]);
      expect(await w.waitingRequests()).toEqual([]);
    },
  );

  it("gives a connected agent the page that turns on a macOS permission, and asks for it in the task of a Run that calls", async () => {
    const w = await world();
    const agent = keep(
      await connectAgent(w.host, grantOf(w.profileId, { calendar: w.calendar }), "full-access"),
    );
    const run = await dispatchCallerRun(w.host, w.caller, { key: "calendar-off", title: "Plan" });
    closers.unshift(() => run.complete());
    const gateway = keep(await integrationGateway(run.integrationTools));
    const path = pathForms(namespaceOf(w.calendar), "list_events")[0]!;
    const calls = { path, input: inputOf("list_events") };
    const listed = async () => {
      const page = (await agent.call("discover", {
        id: `tools[${JSON.stringify(namespaceOf(w.calendar))}]`,
      })) as { structuredContent: { items?: { id: string; blocked?: unknown }[] } };
      const search = (await gateway.call("plugin_search", { query: "calendar" })) as {
        items: { path: string; blocked?: unknown }[];
        namespaces: { blocked?: unknown }[];
      };
      return {
        connection: page.structuredContent.items?.find(({ id }) => id === path)?.blocked,
        run:
          search.items.find((item) => item.path === path)?.blocked ??
          search.namespaces.find(({ blocked }) => blocked)?.blocked,
      };
    };
    w.helper.grants.calendars = "requestable";
    await waitForCondition(async () => {
      const { connection, run: seen } = await listed();
      return connection !== undefined && seen !== undefined;
    });

    const { connection, run: seen } = await listed();
    const off = { code: "permission_required", message: "Calendar is off on Studio Mac." };
    expect(connection).toEqual({
      ...off,
      next: expect.stringContaining(`/settings/devices/${w.mac}`),
    });
    expect(seen).toEqual({ ...off, next: expect.stringContaining("Use plugin_call.") });
    expect(callError(await agent.call("plugin_call", { calls }))).toEqual(connection);
    expect(await w.waitingRequests()).toEqual([]);

    const called = gateway.callRaw("plugin_call", { calls });
    await waitForCondition(async () => (await w.waitingRequests()).length === 1);
    const requestId = (await w.waitingRequests())[0]!.id;
    expect(await w.host.store.requests.get(requestId)).toMatchObject({
      originatingThreadId: run.threadId,
      presentation: { title: "Calendar is off on Studio Mac" },
      settlement: {
        deviceId: w.mac,
        needs: [{ kind: "os-permission", permission: "calendars" }],
      },
    });
    await testRpcData(
      w.host.origin,
      "commands.dispatch",
      {
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId,
        expectedRevision: (await w.host.store.requests.revision(requestId))!,
        response: { kind: "external", value: { decision: "declined" } },
      },
      { headers: w.host.ownerHeaders },
    );
    expect((await called).structuredContent).toMatchObject({ status: "declined", requestId });
    expect(w.helper.invocations).toEqual([]);
  });

  const statements = statementsSent;

  it("lists a Run's data apps with no read of each device on the healthy path (rule 7)", async () => {
    const w = await world();
    const run = await dispatchCallerRun(w.host, w.caller, { key: "cost", title: "Plan" });
    closers.unshift(() => run.complete());
    const gateway = keep(await integrationGateway(run.integrationTools));
    // Warm, as a Run's first listing is.
    await gateway.call("plugin_search", { query: "calendar" });
    const sent = await statements(() => gateway.call("plugin_search", { query: "calendar" }));
    console.info(`A Run's plugin_search sends ${sent.length} statements.`);
    // The device's switch and name come with the approval's row the listing reads anyway; its
    // state is the Home's own. No statement reads a device by itself.
    expect(
      sent.filter((sql) => /^select [^;]*from "devices" where "id" = \$1/su.test(sql)),
    ).toEqual([]);
  });

  /** What is lent is read once per listing: never across a wait for the person, never kept
   * from one call of a program to the next. */
  const removedOrChanged = "This local tool was removed or changed; search again.";
  const removeMac = (w: World) =>
    w.host.store.database
      .updateTable("devices")
      .set({ removedAt: new Date() })
      .where("id", "=", w.mac as never)
      .execute();

  it("reads a call held for the person whose app went away meanwhile exactly like a call to an app that never existed", async () => {
    const w = await world();
    const agent = keep(
      await connectAgent(
        w.host,
        grantOf(w.profileId, { calendar: w.calendar }),
        "approval-required",
      ),
    );
    const path = pathForms(namespaceOf(w.calendar), "create_event")[0]!;
    const held = agent.call("plugin_call", { calls: { path, input: dentist } });
    await waitForCondition(async () => (await w.waitingRequests()).length > 0);
    const [request] = await w.waitingRequests();
    await removeMac(w);
    await testRpcData(
      w.host.origin,
      "commands.dispatch",
      {
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId: request!.id,
        expectedRevision: (await w.host.store.requests.revision(request!.id as never))!,
        response: { kind: "form", answers: { decision: ["allow"] } },
      },
      { headers: w.host.ownerHeaders },
    );
    const reply = await held;
    // After the wait what is lent is read again: the app is not lent, and reads as one that
    // never existed (rule 5), never with a device's raw error.
    const invented = `con_${randomUUID()}`;
    const absentPath = pathForms(namespaceOf(invented), "create_event")[0]!;
    // An app that never existed is refused before anyone is asked.
    const absent = await agent.call("plugin_call", { calls: { path: absentPath, input: dentist } });
    // Its error is the one an app that never existed gets; the reply also carries the receipt of
    // the operation the person was asked about, which failed with nothing sent.
    const error = (value: unknown) =>
      (value as { structuredContent?: { error?: unknown } }).structuredContent?.error;
    expect(error(reply)).toEqual(error(absent));
    expect((reply as { structuredContent?: { status?: string } }).structuredContent?.status).toBe(
      "failed",
    );
    expect(JSON.stringify(reply)).not.toContain("Active self Runner");
    expect(w.helper.invocations).toEqual([]);
  });

  it("tells a program's later call whose app went away after its first call that it was removed or changed", async () => {
    const w = await world();
    const agent = keep(await connectAgent(w.host, grantOf(w.profileId, { calendar: w.calendar })));
    const namespace = `tools[${JSON.stringify(namespaceOf(w.calendar))}]`;
    const path = pathForms(namespaceOf(w.calendar), "list_calendars")[0]!;
    // The first call reaches the Mac, which is removed while it answers.
    w.helper.answer = () => removeMac(w).then(() => ({ calendars: [] }));
    const reply = await agent.call("plugin_execute", {
      namespace,
      code: `const first = await ${path}({}); let second; try { second = await ${path}({}); } catch (error) { second = String(error.message ?? error); } return { first, second };`,
    });
    expect(JSON.stringify(reply), JSON.stringify(reply)).toContain(removedOrChanged);
    expect(w.helper.invocations).toHaveLength(1);
  });

  it("says the person's Off setting for every tool, in the listing and the call, to a connected agent and a Run", async () => {
    const w = await world();
    const agent = keep(await connectAgent(w.host, grantOf(w.profileId, { calendar: w.calendar })));
    const run = await dispatchCallerRun(w.host, w.caller, { key: "setting", title: "Plan" });
    closers.unshift(() => run.complete());
    const gateway = keep(await integrationGateway(run.integrationTools));
    await setPluginAccess(w, "off");
    const path = pathForms(namespaceOf(w.calendar), "create_event")[0]!;
    const off = {
      code: "access_denied",
      message: "This plugin is Off for agents.",
      next: "The person can change this plugin’s access in Plugins. Continue with the tools you can use.",
    };
    // The plugin list leaves an Off plugin out, so a connection's discover, built on it, reads it
    // as not there; its call says Off.
    const page = (
      await agent.call("discover", { id: `tools[${JSON.stringify(namespaceOf(w.calendar))}]` })
    ).structuredContent as { error?: { code?: string } };
    expect(page.error?.code).toBe("not_found");
    expect(callError(await agent.call("plugin_call", { calls: { path, input: dentist } }))).toEqual(
      off,
    );
    // Off keeps the whole app, so the Run's search says so once, on its namespace.
    const search = (await gateway.call("plugin_search", { query: "create_event" })) as {
      items: { path: string; blocked?: unknown }[];
      namespaces: { blocked?: unknown }[];
    };
    expect(search.items.map((item) => item.path)).toContain(path);
    expect(search.namespaces.find(({ blocked }) => blocked)?.blocked).toEqual(off);
    expect(
      callError(await gateway.callRaw("plugin_call", { calls: { path, input: dentist } })),
    ).toEqual(off);
    expect(w.helper.invocations).toEqual([]);
    expect(await w.waitingRequests()).toEqual([]);
  });

  /**
   * A selected grant naming exactly one thing learns of the person's devices and apps only what
   * that one thing needs: every reply of every tool it is listed carries none of the ids, names,
   * definition ids, detail sentences or states of anything else the fixture holds, nor the parts
   * of a device's record that are about what it does not hold. A forbidden string the call itself
   * sent (an id it named) is its echo, not a leak.
   */
  const reminders = [
    "apple-reminders",
    "list_reminder_lists",
    "Reminders needs macOS full access to reminders",
  ];
  /** The parts of a device's record no single held thing needs. */
  const deviceRecord = [
    '"drivers"',
    '"capabilities"',
    '"modules"',
    '"allowedModules"',
    '"enrollmentId"',
    '"fullDiskAccess"',
    '"screenRecording"',
    '"accessibility"',
    '"runtimeVersion"',
    '"selfRunnerId"',
  ];
  const holdings: readonly [
    string,
    (w: World) => { readonly grant: AgentGrant; readonly forbidden: readonly string[] },
  ][] = [
    [
      "one Mac app",
      (w) => ({
        grant: {
          scope: "selected",
          tasks: false,
          resources: [
            {
              kind: "computer-app",
              approvalId: w.notes,
              deviceId: w.mac,
              app: { kind: "mac-app", bundleId: notesBundle, teamId: null },
            },
          ],
        } as AgentGrant,
        forbidden: [
          w.calendar,
          namespaceOf(w.calendar),
          "apple-calendar",
          "Calendar on Studio Mac",
          "list_calendars",
          w.profileId,
          w.callerDevice,
          ...reminders,
          ...deviceRecord,
        ],
      }),
    ],
    [
      "one data app, for reading",
      (w) => ({
        grant: {
          scope: "selected",
          tasks: false,
          resources: [
            {
              kind: "plugin",
              target: { kind: "device-account", integrationConnectionId: w.calendar },
              access: "read",
            },
          ],
        } as AgentGrant,
        forbidden: [
          w.notes,
          notesBundle,
          appId(w.mac, notesBundle),
          "macos-app",
          w.profileId,
          w.callerDevice,
          ...reminders,
          ...deviceRecord,
        ],
      }),
    ],
    [
      "one browser profile",
      (w) => ({
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: w.profileId as never }],
        } as AgentGrant,
        forbidden: [
          w.calendar,
          namespaceOf(w.calendar),
          "apple-calendar",
          "Calendar on Studio Mac",
          w.notes,
          notesBundle,
          appId(w.mac, notesBundle),
          "macos-app",
          w.mac,
          "Studio Mac",
          w.callerDevice,
          ...reminders,
          ...deviceRecord,
        ],
      }),
    ],
  ];
  /** Every string an argument carries, at any depth. */
  const sent = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.flatMap(sent)
        : value && typeof value === "object"
          ? Object.values(value).flatMap(sent)
          : [];

  it.each(holdings)(
    "shows a grant of %s nothing of anything else on the person's devices, in any reply of any tool",
    async (_, holding) => {
      const w = await world();
      w.helper.answer = () => ({ calendars: [], events: [] });
      // Reminders reports its permission missing before the sweep reads anything.
      await waitForCondition(async () =>
        JSON.stringify(
          (
            await (
              await connectAgent(w.host, { scope: "everything" })
            ).call("opensteer_state", {
              area: "devices",
            })
          ).structuredContent,
        ).includes("Reminders needs macOS full access"),
      );
      const { grant, forbidden } = holding(w);
      const everything = keep(await connectAgent(w.host, { scope: "everything" }));
      const agent = keep(await connectAgent(w.host, grant));
      // Every id the fixtures know, as an Everything connection is shown them.
      const ids = new Set<string>([w.calendar, w.notes, w.mac, w.callerDevice, w.profileId]);
      const root = (await everything.call("discover", {})).structuredContent as {
        items: { id: string }[];
      };
      for (const { id } of root.items) {
        ids.add(id);
        const detail = (await everything.call("discover", { id })).structuredContent as {
          items?: { id: string }[];
        };
        for (const item of detail.items ?? []) ids.add(item.id);
      }
      const tools = await agent.tools();
      const schemas = new Map(tools.map((tool) => [tool.name, tool]));
      const values: Value[] = [...ids];
      const paths: Value[] = [
        ...values.filter((id) => typeof id === "string" && id.startsWith("tools")),
        ...calendarTools.flatMap((tool) => pathForms(namespaceOf(w.calendar), tool)),
      ];
      const calls: [string, Args][] = [];
      for (const name of [...schemas.keys(), ...retired]) {
        const plain = sweep[name]?.(
          name.startsWith("plugin_") || name === "discover" ? paths.concat(values) : values,
        ) ?? [{}];
        for (const args of plain) calls.push([name, args]);
        const properties = Object.keys(
          (schemas.get(name)?.inputSchema as { properties?: Record<string, unknown> } | undefined)
            ?.properties ?? {},
        ).filter((property) => !notAnId.has(property));
        for (const property of properties)
          for (const id of values) calls.push([name, { ...plain[0], [property]: id }]);
      }
      const startsTheProfile = ([name, args]: [string, Args]) =>
        name === "browser_connect" &&
        (args.profileId === w.profileId || (args.profileId === undefined && !args.tabId));
      const leaks: string[] = [];
      // Deduplicate calls that resolve to identical MCP arguments.
      const seenCallKeys = new Set<string>();
      const swept = calls.filter((call) => {
        if (startsTheProfile(call)) return false;
        const [name, args] = call;
        const key = JSON.stringify([name, resolve(args, {})]);
        if (seenCallKeys.has(key)) return false;
        seenCallKeys.add(key);
        return true;
      });
      for (let start = 0; start < swept.length; start += 16)
        await Promise.all(
          swept.slice(start, start + 16).map(async ([name, args]) => {
            const resolved = resolve(args, {}) as Args;
            const text = JSON.stringify(await reply(agent, name, resolved));
            const echoed = sent(resolved);
            for (const word of forbidden)
              if (text.includes(word) && !echoed.some((value) => value.includes(word)))
                leaks.push(
                  `${name} ${JSON.stringify(resolved).slice(0, 160)}: ${word} in …${text.slice(
                    Math.max(0, text.indexOf(word) - 120),
                    text.indexOf(word) + 120,
                  )}`,
                );
          }),
        );
      expect([...new Set(leaks)]).toEqual([]);
      const catalog = await agent.call("opensteer_plugin_catalog", { search: "fixture" });
      expect(catalog.structuredContent?.items, JSON.stringify(catalog.content)).toEqual([
        {
          id: "fixture",
          name: "Catalog fixture",
          description: "Hermetic catalog plugin",
          accounts: [],
        },
      ]);
      // What it holds it still learns: the device a Mac app is on, online, its Apps switch, and
      // whether computer use is ready there.
      if (
        grant.scope === "selected" &&
        grant.resources.some(({ kind }) => kind === "computer-app")
      ) {
        const devices = (await agent.call("opensteer_state", { area: "devices" }))
          .structuredContent as { view: { machines: Record<string, unknown>[] } };
        expect(devices.view.machines).toMatchObject([
          {
            id: w.mac,
            name: "Studio Mac",
            status: "online",
            access: { policy: { apps: true } },
            computerUse: { state: expect.any(String) },
          },
        ]);
        // Of its apps, only the Mac-app state (this Mac reports none: it runs no computer use).
        expect(
          (devices.view.machines[0]!.apps as { definitionId: string }[]).filter(
            ({ definitionId }) => definitionId !== "macos-app",
          ),
        ).toEqual([]);
      }
      expect(await w.waitingRequests()).toEqual([]);
    },
    // Asks every tool twice, with two connections: 15 s on its own, over 30 s beside heavy files.
    60_000,
  );

  /** Mac apps too: what the device refuses is listed as a call to the app says it. */
  const macStates: readonly [string, (world: World) => Promise<void>][] = [
    [
      "agents can't use the device",
      async (w) => {
        await w.host.store.database
          .updateTable("devices")
          .set({
            accessPolicy: sql`jsonb_set(access_policy, '{use}', 'false')`,
            accessPolicyRevision: sql`access_policy_revision + 1`,
          } as never)
          .where("id", "=", w.mac as never)
          .execute();
      },
    ],
    ["the device is offline", (w) => w.computer.close()],
  ];

  it.each(macStates)(
    "lists a Mac app that is lent but cannot be reached (%s) with its call's reason, asking no one",
    async (_, change) => {
      const w = await world();
      const agent = keep(
        await connectAgent(
          w.host,
          {
            scope: "selected",
            tasks: false,
            resources: [
              {
                kind: "computer-app",
                approvalId: w.notes,
                deviceId: w.mac,
                app: { kind: "mac-app", bundleId: notesBundle, teamId: null },
              },
            ],
          } as AgentGrant,
          "approval-required",
        ),
      );
      await change(w);
      const listed = async () => {
        const root = (await agent.call("discover", {})).structuredContent as {
          items: { id: string; kind: string; reachable?: boolean; blocked?: unknown }[];
        };
        return root.items.find((item) => item.id === appId(w.mac, notesBundle));
      };
      const called = callError(
        await agent.call("computer_use", {
          computerId: w.mac,
          app: notesBundle,
          code: "const app = await target; print(app.name);",
          readOnly: true,
        }),
      );
      expect(called).toBeDefined();
      await waitForCondition(async () => (await listed())?.blocked !== undefined);
      // The reason, as the call says it (its error also lists what it performed: nothing).
      const { code, message, next } = called as { code: string; message: string; next: string };
      expect((called as { performed?: unknown }).performed ?? []).toEqual([]);
      expect(await listed()).toMatchObject({ reachable: false, blocked: { code, message, next } });
      expect(await w.waitingRequests()).toEqual([]);
    },
  );

  it.each(macStates)(
    "refuses a Supervised write to a Mac app the device refuses (%s) with the device's reason, opening no Request",
    async (_, change) => {
      const w = await world();
      const agent = keep(
        await connectAgent(
          w.host,
          {
            scope: "selected",
            tasks: false,
            resources: [
              {
                kind: "computer-app",
                approvalId: w.notes,
                deviceId: w.mac,
                app: { kind: "mac-app", bundleId: notesBundle, teamId: null },
              },
            ],
          } as AgentGrant,
          "approval-required",
        ),
      );
      await change(w);
      const call = (readOnly: boolean) =>
        agent.call("computer_use", {
          computerId: w.mac,
          app: notesBundle,
          code: "const app = await target; print(app.name);",
          readOnly,
        });
      const read = callError(await call(true)) as { code: string; message: string; next: string };
      // A write the person would be asked about: the device's refusal comes first, as for a read.
      const written = callError(await call(false)) as {
        code: string;
        message: string;
        next: string;
      };
      expect(written).toMatchObject({ code: read.code, message: read.message, next: read.next });
      expect(await w.waitingRequests()).toEqual([]);
    },
  );

  it("refuses wrong tool shapes with invalid_input before looking up the grant, identically whether or not the caller holds the target", async () => {
    const w = await world();
    w.helper.answer = () => ({ calendars: [], events: [] });
    const holder = keep(
      await connectAgent(
        w.host,
        grantOf(w.profileId, { calendar: w.calendar, notes: { id: w.notes, device: w.mac } }),
      ),
    );
    const other = keep(
      await connectAgent(
        w.host,
        grantOf(w.profileId, {
          calendar: `con_${randomUUID()}`,
          notes: { id: `con_${randomUUID()}`, device: w.mac },
        }),
      ),
    );
    const p1 = pathForms(namespaceOf(w.calendar), "list_calendars")[0]!;
    const p2 = pathForms(namespaceOf(w.calendar), "list_events")[0]!;
    const otherPlugin = pathForms(namespaceOf(`con_${randomUUID()}`), "list_calendars")[0]!;
    const ns = `tools[${JSON.stringify(namespaceOf(w.calendar))}]`;
    const big = "a".repeat(25_000);

    // Valid array form for one plugin still runs for the holder and reads not_found for non-holder.
    for (const calls of [
      [{ path: p1, input: {} }],
      [
        { path: p1, input: {} },
        { path: p2, input: day },
      ],
    ]) {
      expect((await holder.call("plugin_call", { calls })).structuredContent).toMatchObject({
        status: "completed",
      });
      expect(callError(await other.call("plugin_call", { calls }))).toEqual({
        code: "not_found",
        message: "That item is unavailable.",
        next: null,
      });
    }

    const invocationsBefore = w.helper.invocations.length;
    const wrongShapes: readonly [string, string, Args][] = [
      ["plugin_call empty array", "plugin_call", { calls: [] }],
      ["plugin_call array missing input", "plugin_call", { calls: [{ path: p1 }] }],
      [
        "plugin_call malformed bracket path with newline",
        "plugin_call",
        {
          calls: {
            path: `tools[${JSON.stringify(namespaceOf(w.calendar))}]["line\nbreak"]`,
            input: {},
          },
        },
      ],
      [
        "plugin_call array naming two plugins",
        "plugin_call",
        {
          calls: [
            { path: p1, input: {} },
            { path: otherPlugin, input: {} },
          ],
        },
      ],
      ["plugin_call oversized object", "plugin_call", { calls: { path: p1, input: { big } } }],
      ["plugin_call oversized array", "plugin_call", { calls: [{ path: p1, input: { big } }] }],
      [
        "plugin_execute oversized code",
        "plugin_execute",
        { namespace: ns, code: `return "${big}";` },
      ],
      ["plugin_execute missing namespace", "plugin_execute", { code: "return 1;" }],
      [
        "computer_use missing app on Mac-app grant",
        "computer_use",
        { code: "help()", computerId: w.mac },
      ],
      ["browser_use oversized code", "browser_use", { code: `return "${big}";` }],
      ["opensteer_command empty", "opensteer_command", {}],
    ];

    for (const [label, tool, args] of wrongShapes) {
      const held = (await holder.call(tool, args)).structuredContent;
      const unheld = (await other.call(tool, args)).structuredContent;
      expect(held, label).toMatchObject({ error: { code: "invalid_input" } });
      expect(unheld, label).toEqual(held);
    }
    expect(w.helper.invocations).toHaveLength(invocationsBefore);
    expect(await w.waitingRequests()).toEqual([]);
  });
});
