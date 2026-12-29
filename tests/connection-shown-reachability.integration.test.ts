import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agentOperationHoldMs,
  hiddenTargetMessage,
  type AgentGrant,
} from "../packages/core/src/index.js";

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
  const { world, calendarGrant, notesOn, grantOf, reply, resolve } = createConnectionShownHarness(
    () => database!.url,
    keep,
  );
  const only = (resource: ReturnType<typeof notesOn> | ReturnType<typeof calendarGrant>) =>
    ({ scope: "selected", tasks: false, resources: [resource] }) as AgentGrant;

  /** What the Home says keeps a call from running, as a connected agent or a Run reads it. */
  const callError = (raw: unknown) => {
    const result = (raw as { structuredContent?: Record<string, unknown> }).structuredContent;
    const execution = (result?.result as { execution?: { value?: { error?: unknown } } })
      ?.execution;
    return execution?.value?.error ?? result?.error;
  };
  /** What keeps a thing that is lent from being reached. */
  const states: readonly [string, (world: World) => Promise<unknown>][] = [
    [
      "agents can't use the device",
      (w) => w.choose({ kind: "device", deviceId: w.mac, access: "none" }),
    ],
    ["the device is offline", (w) => w.computer.close()],
  ];

  it.each(states)(
    "lists a plugin that is lent but cannot be reached (%s) with its call's reason, to a connected agent and a Run, asking no one",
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
      /** Each tool's reason as both listings say it. */
      const listings = async () => {
        const [page, search] = (await Promise.all([
          agent.call("discover", { id: namespace }).then((reply) => reply.structuredContent),
          gateway.call("plugin_search", { query: "calendar" }),
        ])) as [
          { items?: { id: string; blocked?: unknown }[] },
          {
            items: { path: string; blocked?: unknown }[];
            namespaces: { blocked?: unknown }[];
          },
        ];
        const appBlocked = search.namespaces.find(({ blocked }) => blocked)?.blocked;
        return calendarTools.map((tool) => ({
          tool,
          connection: page.items?.find(({ id }) => id === path(tool))?.blocked,
          run: search.items.find((item) => item.path === path(tool))?.blocked ?? appBlocked,
        }));
      };
      await change(w);
      let listed: Awaited<ReturnType<typeof listings>> = [];
      await waitForCondition(async () => {
        listed = await listings();
        return listed.every(({ connection, run }) => connection && run);
      }).catch((error: unknown) => {
        throw new Error(`${String(error)}: ${JSON.stringify(listed)}`);
      });
      let slowest = 0;
      const timed = async (call: Promise<unknown>) => {
        const from = Date.now();
        const answer = callError(await call);
        slowest = Math.max(slowest, Date.now() - from);
        return answer;
      };
      await Promise.all(
        listed.map(async ({ tool, connection, run }) => {
          const args = { calls: { path: path(tool), input: inputOf(tool) } };
          for (const [said, called] of [
            [connection, await timed(agent.call("plugin_call", args))],
            [run, await timed(gateway.callRaw("plugin_call", args))],
          ]) {
            const denial =
              state === "agents can't use the device"
                ? {
                    ...(said as object),
                    access: {
                      because: "rule",
                      tool,
                      target: {
                        kind: "plugin",
                        pluginId: w.calendar,
                        source: { kind: "device", deviceId: w.mac },
                      },
                    },
                  }
                : said;
            expect(called, `${tool}: ${JSON.stringify({ said, called })}`).toEqual(denial);
          }
        }),
      );
      // Nothing waits for the Mac or a person, so an agent reads the reason at once.
      console.info(`The slowest refused call took ${slowest} ms (${state}).`);
      expect(slowest).toBeLessThan(agentOperationHoldMs / 2);
      expect(w.computer.calls).toEqual([]);
      expect(await w.waitingRequests()).toEqual([]);
    },
  );

  it("lists a Run's plugins with no read of each device on the healthy path (rule 7)", async () => {
    const w = await world();
    const run = await dispatchCallerRun(w.host, w.caller, { key: "cost", title: "Plan" });
    closers.unshift(() => run.complete());
    const gateway = keep(await integrationGateway(run.integrationTools));
    // Warm, as a Run's first listing is.
    await gateway.call("plugin_search", { query: "calendar" });
    const sent = await statementsSent(() => gateway.call("plugin_search", { query: "calendar" }));
    console.info(`A Run's plugin_search sends ${sent.length} statements.`);
    // The device's rule and name come with the row the listing reads anyway; its state is the
    // Home's own. No statement reads a device by itself.
    expect(
      sent.filter((sql) => /^select [^;]*from "devices" where "id" = \$1/su.test(sql)),
    ).toEqual([]);
  });

  /** What is lent is read once per listing: never across a wait for the person, never kept
   * from one call of a program to the next. */
  const removedOrChanged = "This local tool was removed or changed.";
  const removeMac = (w: World) =>
    w.host.store.database
      .updateTable("devices")
      .set({ removedAt: new Date() })
      .where("id", "=", w.mac as never)
      .execute();

  it("reads a call held for the person whose plugin went away meanwhile exactly like a call to one that never existed", async () => {
    const w = await world();
    const agent = keep(
      await connectAgent(
        w.host,
        grantOf(w.profileId, { calendar: w.calendar }),
        "approval-required",
      ),
    );
    const path = pathForms(namespaceOf(w.calendar), "create_event")[0]!;
    const args = { calls: { path, input: dentist } };
    const pending = (await agent.call("plugin_call", args)).structuredContent;
    expect(pending).toMatchObject({ status: "pending", operationId: expect.any(String) });
    const held = agent.call("plugin_call", { ...args, operationId: pending!.operationId });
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
    // After the wait what is lent is read again: the plugin is not lent, and reads as one that
    // never existed (rule 5), never with a device's raw error.
    const invented = `app_${randomUUID()}`;
    const absentPath = pathForms(namespaceOf(invented), "create_event")[0]!;
    // A plugin that never existed is refused before anyone is asked.
    const absent = await agent.call("plugin_call", { calls: { path: absentPath, input: dentist } });
    expect(reply).toEqual(absent);
    expect(reply).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "not_found", message: hiddenTargetMessage, next: null } },
    });
    for (const key of ["status", "operationId", "receipt"])
      expect(reply).not.toHaveProperty("structuredContent." + key);
    expect(JSON.stringify(reply)).not.toContain("Active self Runner");
    expect(w.computer.calls).toEqual([]);
  });

  it("tells a program's later call whose plugin went away after its first call that it was removed or changed", async () => {
    const w = await world();
    const agent = keep(await connectAgent(w.host, grantOf(w.profileId, { calendar: w.calendar })));
    const namespace = `tools[${JSON.stringify(namespaceOf(w.calendar))}]`;
    const path = pathForms(namespaceOf(w.calendar), "list_calendars")[0]!;
    // The first call reaches the Mac, which is removed while it answers.
    w.computer.script.call = () => removeMac(w).then(() => ({ calendars: [] }));
    const reply = await agent.call("plugin_execute", {
      namespace,
      code: `const first = await ${path}({}); let second; try { second = await ${path}({}); } catch (error) { second = String(error.message ?? error); } return { first, second };`,
    });
    expect(JSON.stringify(reply), JSON.stringify(reply)).toContain(removedOrChanged);
    expect(w.computer.calls).toHaveLength(1);
  });

  it("lists nothing of a plugin the person refused, and says so to a call that names it, asking no one", async () => {
    const w = await world();
    const agent = keep(await connectAgent(w.host, grantOf(w.profileId, { calendar: w.calendar })));
    const run = await dispatchCallerRun(w.host, w.caller, { key: "refused", title: "Plan" });
    closers.unshift(() => run.complete());
    const gateway = keep(await integrationGateway(run.integrationTools));
    await w.setCalendar(w.calendar, "refuse");
    const refused = pathForms(namespaceOf(w.calendar), "create_event")[0]!;
    const page = await agent.call("discover", {
      id: `tools[${JSON.stringify(namespaceOf(w.calendar))}]`,
    });
    expect(page.structuredContent).toMatchObject({ error: { code: "not_found" } });
    const search = (await gateway.call("plugin_search", { query: "create_event" })) as {
      items: { path: string }[];
    };
    expect(search.items.map((item) => item.path)).not.toContain(refused);
    const args = { calls: { path: refused, input: dentist } };
    for (const reply of [
      await agent.call("plugin_call", args),
      await gateway.callRaw("plugin_call", args),
    ])
      expect(callError(reply)).toMatchObject({
        code: "access_denied",
        access: {
          because: "rule",
          tool: "create_event",
          target: {
            kind: "plugin",
            pluginId: w.calendar,
            source: { kind: "device", deviceId: w.mac },
          },
        },
      });
    expect(w.computer.calls).toEqual([]);
    expect(await w.waitingRequests()).toEqual([]);
  });

  /**
   * A selected grant naming exactly one thing learns of the person's devices and apps only what
   * that one thing needs: every reply of every tool it is listed carries none of the ids, names,
   * definition ids, detail sentences or states of anything else the fixture holds, nor the parts
   * of a device's record that are about what it does not hold. A forbidden string the call itself
   * sent (an id it named) is its echo, not a leak.
   */
  const reminders = (w: World) => [w.reminders, namespaceOf(w.reminders), "list_reminder_lists"];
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
        grant: only(notesOn(w.mac)),
        forbidden: [
          w.calendar,
          namespaceOf(w.calendar),
          "list_calendars",
          w.profileId,
          w.callerDevice,
          ...reminders(w),
          ...deviceRecord,
        ],
      }),
    ],
    [
      "one plugin, for reading",
      (w) => ({
        grant: only(calendarGrant(w.calendar, "read")),
        forbidden: [
          notesBundle,
          appId(w.mac, notesBundle),
          "macos-app",
          w.profileId,
          w.callerDevice,
          ...reminders(w),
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
          notesBundle,
          appId(w.mac, notesBundle),
          "macos-app",
          w.mac,
          "Studio Mac",
          w.callerDevice,
          ...reminders(w),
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
      w.computer.script.call = () => ({ calendars: [], events: [] });
      const { grant, forbidden } = holding(w);
      const everything = keep(await connectAgent(w.host, { scope: "everything" }));
      const agent = keep(await connectAgent(w.host, grant));
      // Every id the fixtures know, as an Everything connection is shown them.
      const ids = new Set<string>([w.calendar, w.mac, w.callerDevice, w.profileId]);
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
        grant.resources.some(({ kind }) => kind === "device-thing")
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
  it.each(states)(
    "lists a Mac app that is lent but cannot be reached (%s) with its call's reason, asking no one",
    async (_, change) => {
      const w = await world();
      const agent = keep(await connectAgent(w.host, only(notesOn(w.mac)), "approval-required"));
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

  it.each(states)(
    "refuses a Supervised write to a Mac app the device refuses (%s) with the device's reason, opening no Request",
    async (_, change) => {
      const w = await world();
      const agent = keep(await connectAgent(w.host, only(notesOn(w.mac)), "approval-required"));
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
    w.computer.script.call = () => ({ calendars: [], events: [] });
    const holder = keep(
      await connectAgent(
        w.host,
        grantOf(w.profileId, { calendar: w.calendar, notes: { device: w.mac } }),
      ),
    );
    const other = keep(
      await connectAgent(
        w.host,
        grantOf(w.profileId, {
          calendar: `app_${randomUUID()}`,
          notes: { device: `rnr_${randomUUID()}` },
        }),
      ),
    );
    const p1 = pathForms(namespaceOf(w.calendar), "list_calendars")[0]!;
    const p2 = pathForms(namespaceOf(w.calendar), "list_events")[0]!;
    const otherPlugin = pathForms(namespaceOf(`app_${randomUUID()}`), "list_calendars")[0]!;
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
        message: hiddenTargetMessage,
        next: null,
      });
    }

    const invocationsBefore = w.computer.calls.length;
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
    expect(w.computer.calls).toHaveLength(invocationsBefore);
    expect(await w.waitingRequests()).toEqual([]);
  });
});
