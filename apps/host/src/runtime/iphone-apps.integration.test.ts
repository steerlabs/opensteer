import { randomUUID, generateKeyPairSync, type KeyObject } from "node:crypto";
import { channelProviderCatalog } from "@opensteer/channel-core";
import {
  createId,
  deviceFeatures,
  deviceThingId,
  type AccessDecision,
  type AgentGrant,
  type DeviceId,
  type DevicePermissionsMap,
} from "@opensteer/core";
import { AgentConnectionStore, lentDeviceThings } from "@opensteer/database";
import {
  RunnerChallengeSchema,
  RunnerDescriptorSchema,
  hostApi,
  iphoneIntegrationsProtocolVersion,
  pluginServersPhoneReason,
  runEventsCapability,
  runnerDeviceFactsCapability,
  type RunnerDescriptor,
} from "@opensteer/protocol";
import {
  createRunnerAuthenticationSignature,
  createRunnerEnrollmentSignature,
} from "@opensteer/runner-auth";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { deviceFeatureProviderId, localNamespace } from "../plugins/provider-names.js";
import { testRpcData, testRpcRequest } from "../server/test-host-api-request.js";
import { connectAgent } from "./connected-agent.test-support.js";
import {
  integrationGateway,
  openAuxiliaryStream,
  pluginCall,
  waitForClose,
  waitForMessage,
} from "./computer-apps.test-support.js";
import {
  closed,
  configurePersonalRemoteAccess,
  connectCallerMachine,
  connectPrimary,
  createMachineAccessDatabase,
  dispatchCallerRun,
  resetMachineAccessDatabase,
  revokeMachine,
  startMachineAccessWireHost,
  waitForCondition,
  type MachineAccessWireHost,
} from "./machine-access-protocol.test-support.js";
import { answerPhonePlugins } from "./swift-plugin-responder.test-support.js";

// The phone is scripted, not Swift/EventKit.
const baseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = baseUrl ? describe : describe.skip;
/** What an iPhone's app has of its own; its screen goes through a Mac. */
const features = deviceFeatures.filter((feature) => feature !== "screen");
type Feature = (typeof features)[number];
const mismatch = "runner-device-profile-mismatch";

integration.sequential("iPhone Host contract", () => {
  let database: Awaited<ReturnType<typeof createMachineAccessDatabase>>;
  let host: MachineAccessWireHost;
  const closers: (() => Promise<void>)[] = [];
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseUrl!);
  }, 120_000);
  beforeEach(async () => {
    await resetMachineAccessDatabase(database.url);
  });
  afterEach(async () => {
    const failures: unknown[] = [];
    for (const close of closers.splice(0)) {
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "iPhone journey cleanup");
  }, 60_000);
  afterAll(async () => {
    await database?.drop();
  }, 120_000);
  const start = async (manualRunner = false) => {
    host = await startMachineAccessWireHost(database.url, { remoteAccess: true, manualRunner });
    closers.unshift(() => host.close());
    return host;
  };
  const keep = <T extends { close(): Promise<void> }>(value: T): T => {
    closers.unshift(() => value.close());
    return value;
  };
  /** The person's choice for one of a phone's features, on its page. */
  const choose = async (
    deviceId: DeviceId,
    kind: Feature,
    rule: AccessDecision,
    tools: "readOnly" | "all" = "all",
  ) =>
    expect(
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "access.set",
          idempotencyKey: randomUUID(),
          change: { kind, deviceId, rule, tools: { kind: tools } },
        },
        { headers: host.ownerHeaders },
      ),
    ).toMatchObject({ outcome: "saved", decision: rule });
  /** A tool's path on one phone, in the form the engine writes or, bracketed, also takes. */
  const path = (
    phone: { readonly name: string; readonly deviceId: DeviceId },
    tool = "list_calendars",
    bracket = false,
  ) => {
    const namespace = localNamespace(
      `calendar-${phone.name.toLowerCase().replaceAll(" ", "-")}`,
      deviceFeatureProviderId(deviceThingId(phone.deviceId, "calendar")),
    );
    return `tools[${JSON.stringify(namespace)}]${bracket ? `[${JSON.stringify(tool)}]` : `.${tool}`}`;
  };

  /** Two iPhones, each with its Calendar set to Allow by the person from its page. */
  const calendarsAllowed = async (
    firstTools: "readOnly" | "all" = "readOnly",
    secondTools = firstTools,
  ) => {
    await start(true);
    // The Home's own computer is connected first, as it is whenever other devices join.
    const caller = keep(
      await connectCallerMachine(host, {
        name: "Caller",
        token: host.hostingRunnerEnrollmentToken,
      }),
    );
    const add = async (name: string, tools: "readOnly" | "all") => {
      const slug = name.toLowerCase().replaceAll(" ", "-");
      const phone = keep(
        await connectPhone(host, (await mint(host, slug, "iphone", name)).token, {
          ...iphoneDescriptor(),
          name,
        }),
      );
      const deviceId = await host.store.requireSelfDeviceId(phone.runnerId);
      await choose(deviceId, "calendar", "allow", tools);
      return Object.assign(phone, { name, deviceId });
    };
    return {
      caller,
      first: await add("Test iPhone", firstTools),
      second: await add("Travel iPhone", secondTools),
    };
  };
  type Phone = Awaited<ReturnType<typeof calendarsAllowed>>["first"];
  const named = (phone: Phone, access: "read" | "read-write"): AgentGrant => ({
    scope: "selected",
    tasks: false,
    resources: [{ kind: "device-thing", deviceId: phone.deviceId, thing: "calendar", access }],
  });
  /** One plugin call as a connected agent reads it: the tool's value, or why it failed. */
  const agentPluginCall = async (
    agent: Awaited<ReturnType<typeof connectAgent>>,
    toolPath: string,
    input: Record<string, unknown> = {},
    operationId?: string,
  ) => {
    const raw = await agent.call("plugin_call", { calls: { path: toolPath, input }, operationId });
    const result = raw.structuredContent as Record<string, unknown> | undefined;
    const execution = (result?.result as { execution?: { ok?: boolean; value?: unknown } })
      ?.execution;
    const call = execution?.value as { ok?: boolean; value?: unknown; error?: unknown } | undefined;
    if (execution?.ok && call?.ok) return { value: call.value, raw };
    const error = call?.error ?? result?.error ?? raw;
    const message =
      typeof error === "object" && error !== null && "message" in error ? error.message : error;
    return { failure: typeof message === "string" ? message : JSON.stringify(message), raw };
  };

  const dentist = { title: "Dentist", start: "2026-10-01T09:00", end: "2026-10-01T10:00" };
  /** What reached a phone as a write. */
  const creates = (phone: Phone) =>
    phone.invocations.filter(({ operation }) => operation === "create_event").length;
  const waitingRequests = () =>
    host.store.database
      .selectFrom("requests")
      .select(["id", "status"])
      .where("status", "=", "pending")
      .execute();
  const answerRequest = async (requestId: string, decision: "allow" | "deny") =>
    testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId,
        expectedRevision: (await host.store.requests.revision(requestId as never))!,
        response: { kind: "form", answers: { decision: [decision] } },
      },
      { headers: host.ownerHeaders },
    );
  /** The tools of a plugin's namespace as discover shows them to the agent. */
  const discovered = async (agent: Awaited<ReturnType<typeof connectAgent>>, name: string) => {
    const root = (await agent.call("discover", { query: name })).structuredContent as {
      items: { id: string; name: string; access?: string }[];
    };
    const item = root.items.find((entry) => entry.name === name);
    if (!item) throw new Error(`discover did not list ${name}: ${JSON.stringify(root)}`);
    return { item, detail: await agent.call("discover", { id: item.id }) };
  };

  /**
   * The reasons discover gives for a phone's Calendar: on the app in the root listing, on the
   * app's own page, on each of its tools, and on one tool asked by id; and where each tool sends
   * the agent. One reason everywhere, the call's own, or none.
   */
  const discoverReasons = async (
    agent: Awaited<ReturnType<typeof connectAgent>>,
    phone: Phone,
    tool: string,
  ) => {
    const { item, detail } = await discovered(agent, `Calendar on ${phone.name}`);
    const page = detail.structuredContent as {
      item?: { blocked?: unknown; reachable?: boolean };
      items: { blocked?: unknown; use: { tool: string } }[];
    };
    const byId = (await agent.call("discover", { id: path(phone, tool) })).structuredContent as {
      item?: { blocked?: unknown; use: { tool: string } };
    };
    return {
      app: (item as { blocked?: unknown }).blocked,
      reachable: (item as { reachable?: boolean }).reachable,
      tools: [...new Set(page.items.map(({ blocked }) => JSON.stringify(blocked)))].map(
        (blocked) => (blocked === undefined ? undefined : JSON.parse(blocked)),
      ),
      use: [...new Set(page.items.map(({ use }) => use.tool))],
      tool: byId.item?.blocked,
      toolUse: byId.item?.use.tool,
    };
  };
  /** What discover says when it says the call's reason everywhere. */
  const saysEverywhere = (reason: unknown) => ({
    app: reason,
    reachable: false,
    tools: [reason],
    use: ["discover"],
    tool: reason,
    toolUse: "discover",
  });

  it("asks a supervised connected agent before it writes to a feature: allowed it writes once, refused nothing", async () => {
    const { first } = await calendarsAllowed("all");
    const agent = keep(await connectAgent(host, { scope: "everything" }, "approval-required"));
    const { item, detail } = await discovered(agent, "Calendar on Test iPhone");
    expect(item.access).toBe("read-write");
    // Its write tools are offered as usable: supervised asks, it does not forbid.
    expect(JSON.stringify(detail)).toContain("create_event");
    expect(JSON.stringify(detail)).not.toContain("runs read-only");
    const asked = async (operationKey: string) => {
      const args = { calls: { path: path(first, "create_event"), input: dentist }, operationKey };
      const pending = (await agent.call("plugin_call", args)).structuredContent;
      const requests = await waitingRequests();
      expect(requests).toHaveLength(1);
      const requestId = requests[0]!.id;
      expect(pending).toMatchObject({
        status: "pending",
        phase: "approval",
        requestId,
        operationId: expect.any(String),
      });
      return {
        resume: () => agent.call("plugin_call", { ...args, operationId: pending!.operationId }),
        requestId,
      };
    };
    const allowed = await asked("supervised-create");
    expect(creates(first)).toBe(0);
    await answerRequest(allowed.requestId, "allow");
    const done = (await allowed.resume()).structuredContent;
    expect(done, JSON.stringify(done)).toMatchObject({ status: "completed" });
    expect(creates(first)).toBe(1);

    const refused = await asked("supervised-refused");
    await answerRequest(refused.requestId, "deny");
    expect(JSON.stringify(await refused.resume())).toContain("The person did not allow it.");
    expect(creates(first)).toBe(1);
    expect(await waitingRequests()).toEqual([]);
  });

  it("asks before a feature set to Ask first is used, and remembers nothing but the answer", async () => {
    const { first } = await calendarsAllowed();
    await choose(first.deviceId, "calendar", "ask");
    const agent = keep(await connectAgent(host, { scope: "everything" }));
    const pending = (await agentPluginCall(agent, path(first))).raw.structuredContent;
    expect(pending).toMatchObject({
      phase: "access",
      status: "pending",
      operationId: expect.any(String),
    });
    expect(await waitingRequests()).toHaveLength(1);
    const [asked] = await waitingRequests();
    expect(first.invocations).toEqual([]);
    const request = await host.store.requests.get(asked!.id);
    expect(request?.command?.command).toMatchObject({
      type: "access.set",
      change: { kind: "calendar", deviceId: first.deviceId, rule: "allow" },
    });
    // Always allow is the same change the phone's page makes, and the agent can resume.
    await choose(first.deviceId, "calendar", "allow");
    const answered = await agentPluginCall(agent, path(first), {}, pending!.operationId as string);
    expect(answered, JSON.stringify(answered.raw)).toMatchObject({ value: { calendars: [] } });
    expect(first.invocations).toHaveLength(1);
    expect(await waitingRequests()).toEqual([]);
  });

  it("lends and asks for a phone's feature on a Home whose own computer has never connected", async () => {
    await start(true);
    await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "private",
      routeOrigin: "https://personal-iphone.example.test",
    });
    const name = "Test iPhone";
    const phone = keep(
      await connectPhone(host, (await mint(host, "first-device", "iphone", name)).token, {
        ...iphoneDescriptor(),
        name,
      }),
    );
    const deviceId = await host.store.requireSelfDeviceId(phone.runnerId);
    const first = Object.assign(phone, { name, deviceId });
    const settings = () =>
      host.store.database.selectFrom("personalSettings").select("ownerId").execute();
    expect(await settings()).toEqual([]);
    await choose(deviceId, "calendar", "allow");
    const agent = keep(await connectAgent(host, { scope: "everything" }));
    expect((await discovered(agent, `Calendar on ${name}`)).item).toMatchObject({
      reachable: true,
    });
    const allowed = await agentPluginCall(agent, path(first));
    expect(allowed, JSON.stringify(allowed.raw)).toMatchObject({ value: { calendars: [] } });
    await choose(deviceId, "calendar", "ask");
    const pending = (await agentPluginCall(agent, path(first))).raw.structuredContent;
    expect(pending).toMatchObject({
      phase: "access",
      status: "pending",
      operationId: expect.any(String),
    });
    expect(await waitingRequests()).toHaveLength(1);
    await choose(deviceId, "calendar", "allow");
    const answered = await agentPluginCall(agent, path(first), {}, pending!.operationId as string);
    expect(answered, JSON.stringify(answered.raw)).toMatchObject({ value: { calendars: [] } });
    expect(await settings()).toEqual([]);
  });

  it("refuses a write a see-only feature or a read grant does not allow, asking nobody", async () => {
    const { first, second } = await calendarsAllowed("readOnly", "all");
    const supervised = keep(await connectAgent(host, { scope: "everything" }, "approval-required"));
    const seeOnly = await agentPluginCall(supervised, path(first, "create_event"), dentist);
    expect(seeOnly.failure, JSON.stringify(seeOnly.raw)).toBe(
      "Calendar on Test iPhone allows reading only.",
    );
    const readGrant = keep(await connectAgent(host, named(second, "read"), "approval-required"));
    const outsideGrant = await agentPluginCall(readGrant, path(second, "create_event"), dentist);
    expect(outsideGrant.raw).toMatchObject({
      structuredContent: { error: { code: "not_found" } },
    });
    expect(await waitingRequests()).toEqual([]);
    expect([creates(first), creates(second)]).toEqual([0, 0]);
  });

  it("lends an Everything connection the Calendar of each phone it is allowed on, at that phone's access", async () => {
    const { first, second } = await calendarsAllowed();
    const agent = keep(await connectAgent(host, { scope: "everything" }));
    for (const phone of [first, second]) {
      const read = await agentPluginCall(agent, path(phone));
      expect(read, JSON.stringify(read.raw)).toMatchObject({ value: { calendars: [] } });
      expect(phone.invocations).toHaveLength(1);
    }
    const change = await agentPluginCall(agent, path(first, "create_event"), dentist);
    expect(change.failure, JSON.stringify(change.raw)).toBeDefined();
    expect(first.invocations).toHaveLength(1);
  });

  it("lends a selected connection only the feature it names; one it does not name reads as absent", async () => {
    const { first, second } = await calendarsAllowed();
    const agent = keep(await connectAgent(host, named(first, "read")));
    const access = await agent.call("opensteer_state", { area: "access" });
    expect(access.structuredContent).toMatchObject({
      area: "access",
      view: {
        devices: [
          {
            deviceId: first.deviceId,
            files: null,
            apps: null,
            features: [{ kind: "calendar", decision: "allow", tools: { kind: "readOnly" } }],
          },
        ],
        plugins: [],
      },
    });
    expect(JSON.stringify(access)).not.toContain(second.deviceId);
    const other = await agent.call("opensteer_command", {
      command: {
        type: "access.set",
        change: { kind: "calendar", deviceId: second.deviceId, rule: "allow" },
      },
      reason: "Use Calendar",
    });
    expect(other.structuredContent).toMatchObject({ error: { code: "not_found" } });
    const lent = await agentPluginCall(agent, path(first));
    expect(lent, JSON.stringify(lent.raw)).toMatchObject({ value: { calendars: [] } });
    const nowhere = { name: second.name, deviceId: createId("device") };
    const unnamed = await agentPluginCall(agent, path(second));
    const absent = await agentPluginCall(agent, path(nowhere));
    expect(unnamed.failure).toBeDefined();
    expect(unnamed.failure!.replaceAll(path(second), "PATH")).toBe(
      absent.failure!.replaceAll(path(nowhere), "PATH"),
    );
    expect(second.invocations).toHaveLength(0);
  });

  it("follows a grant narrowed to read while its connection is open", async () => {
    const { first } = await calendarsAllowed("all");
    const agent = keep(await connectAgent(host, named(first, "read-write")));
    const wrote = await agentPluginCall(agent, path(first, "create_event"), dentist);
    expect(wrote.failure, JSON.stringify(wrote.raw)).toBeUndefined();
    const { grantRevision } = await host.store.database
      .selectFrom("agentConnections")
      .select("grantRevision")
      .where("id", "=", agent.id)
      .executeTakeFirstOrThrow();
    await new AgentConnectionStore(host.store.database).update(host.ownerId, {
      connectionId: agent.id,
      expectedRevision: grantRevision,
      grant: named(first, "read"),
    });
    const refused = await agentPluginCall(agent, path(first, "create_event"), dentist);
    expect(refused.raw).toMatchObject({ structuredContent: { error: { code: "not_found" } } });
    expect((await agentPluginCall(agent, path(first))).value).toEqual({ calendars: [] });
    expect(creates(first)).toBe(1);
  });

  it.each(["everything", "selected"] as const)(
    "gives %s connections nothing while a feature is refused, and the same replay once allowed again",
    async (scope) => {
      const { first } = await calendarsAllowed();
      const agent = keep(
        await connectAgent(
          host,
          scope === "everything" ? { scope: "everything" } : named(first, "read"),
        ),
      );
      const input = { calls: { path: path(first), input: {} } };
      const before = await agent.call("plugin_call", input);
      const { operationId } = before.structuredContent as { operationId?: string };
      expect(operationId, JSON.stringify(before)).toMatch(/^aop_/u);
      await choose(first.deviceId, "calendar", "refuse", "readOnly");
      const off = await agent.call("plugin_call", { ...input, operationId });
      expect(off.structuredContent, JSON.stringify(off)).toHaveProperty("error");
      await choose(first.deviceId, "calendar", "allow", "readOnly");
      const replay = await agent.call("plugin_call", { ...input, operationId });
      expect(replay.structuredContent).toMatchObject({ operationId, status: "completed" });
      expect(first.invocations).toHaveLength(1);
    },
  );

  it("lends nothing of a refused feature, or on a device that is gone", async () => {
    const { first, second } = await calendarsAllowed();
    const agent = keep(await connectAgent(host, { scope: "everything" }));
    await choose(first.deviceId, "calendar", "refuse");
    const refused = await agentPluginCall(agent, path(first));
    expect(refused.failure, JSON.stringify(refused.raw)).toBeDefined();
    expect(first.invocations).toHaveLength(0);
    const covered = async () =>
      (await lentDeviceThings(host.store.database, host.ownerId, { scope: "everything" })).map(
        ({ id }) => id,
      );
    expect(await covered()).toEqual([deviceThingId(second.deviceId, "calendar")]);
    await host.store.database
      .updateTable("devices")
      .set({ removedAt: new Date() })
      .where("id", "=", second.deviceId)
      .execute();
    expect(await covered()).toEqual([]);
    // A removed phone's Calendar reads exactly like one that never existed.
    const nowhere = { name: second.name, deviceId: createId("device") };
    for (const bracket of [false, true]) {
      const gone = await agent.call("plugin_call", {
        calls: { path: path(second, "list_calendars", bracket), input: {} },
      });
      const absent = await agent.call("plugin_call", {
        calls: { path: path(nowhere, "list_calendars", bracket), input: {} },
      });
      const same = (value: unknown, phone: typeof nowhere) =>
        JSON.stringify(value).replaceAll(
          JSON.stringify(path(phone, "list_calendars", bracket)).slice(1, -1),
          "PATH",
        );
      expect(same(gone, second)).toBe(same(absent, nowhere));
      expect(JSON.stringify(gone)).not.toContain("Travel iPhone");
    }
    const listed = (await agent.call("discover", { query: "Calendar" })).structuredContent;
    expect(JSON.stringify(listed)).not.toContain("Travel iPhone");
    expect(second.invocations).toHaveLength(0);
  });

  it("turns off a phone's screen control for an agent", async () => {
    const { caller, first } = await calendarsAllowed();
    const agent = keep(await connectAgent(host, { scope: "everything" }));
    const screen = { deviceId: first.deviceId, role: "screen", runnerId: caller.runnerId } as const;
    await host.store.database
      .insertInto("deviceDrivers")
      .values({ ...screen, generation: 2, detachedAt: null })
      .execute();
    const done = await agent.call("opensteer_command", {
      command: { type: "phone.screen.detach", deviceId: first.deviceId },
    });
    expect(done.structuredContent, JSON.stringify(done)).toMatchObject({ status: "done" });
    expect(
      await host.store.database
        .selectFrom("deviceDrivers")
        .select("detachedAt")
        .where("deviceId", "=", screen.deviceId)
        .where("role", "=", screen.role)
        .executeTakeFirstOrThrow(),
    ).toEqual({ detachedAt: expect.any(Date) });
  });

  it("keeps a feature available while the phone's screen is refused, and none with the device off", async () => {
    const { first } = await calendarsAllowed();
    const agent = keep(await connectAgent(host, { scope: "everything" }));
    const set = (change: object) =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        { type: "access.set", idempotencyKey: randomUUID(), change } as never,
        { headers: host.ownerHeaders },
      );
    await set({ kind: "screen", deviceId: first.deviceId, rule: "refuse" });
    expect((await agentPluginCall(agent, path(first))).value).toEqual({ calendars: [] });
    await set({ kind: "device", deviceId: first.deviceId, access: "none" });
    const off = await agentPluginCall(agent, path(first));
    expect(off.failure, JSON.stringify(off.raw)).toBeDefined();
    expect(first.invocations).toHaveLength(1);
    // Turned on again, its choice is as the person left it.
    await set({ kind: "device", deviceId: first.deviceId, access: "ask" });
    expect((await agentPluginCall(agent, path(first))).value).toEqual({ calendars: [] });
  });

  /** iOS has not let Opensteer read calendars: the person allows it on the phone. */
  const calendarPermission = "Calendar is off on Test iPhone.";
  const permissionMissing = async (phone: Phone) => {
    phone.says({ calendars: "requestable" });
    await waitForCondition(
      async () =>
        (await machines(host)).find((machine) => machine.selfRunnerId === phone.runnerId)?.facts
          ?.permissions.calendars === "requestable",
    );
  };
  /** What a connected agent reads for a call: the whole reply, as it is sent. */
  const reply = async (
    agent: Awaited<ReturnType<typeof connectAgent>>,
    toolPath: string,
    input: Record<string, unknown> = {},
  ) => (await agent.call("plugin_call", { calls: { path: toolPath, input } })).structuredContent;

  it.each(["everything", "selected"] as const)(
    "tells a connected agent (%s) the iOS permission a feature still needs, in the same words everywhere",
    async (scope) => {
      const { first } = await calendarsAllowed();
      const agent = keep(
        await connectAgent(
          host,
          scope === "everything" ? { scope: "everything" } : named(first, "read"),
        ),
      );
      await permissionMissing(first);
      const off = (await reply(agent, path(first))) as { error: { message: string } };
      expect(off.error.message).toContain(calendarPermission);
      for (const bracket of [false, true])
        expect(
          await reply(agent, path(first, "list_events", bracket), {
            start: "2026-11-26",
            end: "2026-11-27",
          }),
        ).toEqual(off);
      if (scope === "selected")
        expect(await discoverReasons(agent, first, "list_events")).toEqual(
          saysEverywhere(off.error),
        );
      // A change it allows to nobody says that, whatever the phone lacks.
      const change = await agentPluginCall(agent, path(first, "create_event"), dentist);
      if (scope === "everything")
        expect(change.failure).toBe("Calendar on Test iPhone allows reading only.");
      else
        expect(change.raw).toMatchObject({ structuredContent: { error: { code: "not_found" } } });
      expect(first.invocations).toHaveLength(0);
    },
  );

  it("reads a feature outside a connection's grant exactly like one that does not exist, while its phone lacks a permission", async () => {
    const { first, second } = await calendarsAllowed("all");
    const secondOnly = keep(await connectAgent(host, named(second, "read")));
    const readOnly = keep(await connectAgent(host, named(first, "read")));
    await permissionMissing(first);
    const nowhere = { name: first.name, deviceId: createId("device") };
    const same = (value: unknown, phone: typeof nowhere, tool: string, bracket = false) =>
      JSON.stringify(value).replaceAll(
        JSON.stringify(path(phone, tool, bracket)).slice(1, -1),
        "PATH",
      );
    for (const bracket of [false, true]) {
      const call = (phone: typeof nowhere) =>
        secondOnly.call("plugin_call", {
          calls: { path: path(phone, "list_calendars", bracket), input: {} },
        });
      const uncovered = await call(first);
      expect(same(uncovered, first, "list_calendars", bracket)).toBe(
        same(await call(nowhere), nowhere, "list_calendars", bracket),
      );
      expect(JSON.stringify(uncovered)).not.toMatch(/Settings|Test iPhone|person/u);
    }
    // A change the grant does not allow, on the feature it names for reading.
    const write = await readOnly.call("plugin_call", {
      calls: { path: path(first, "create_event"), input: dentist },
    });
    expect(write).toMatchObject({ structuredContent: { error: { code: "not_found" } } });
    expect(JSON.stringify(write)).not.toMatch(/Settings|Test iPhone|person/u);
    expect(await waitingRequests()).toEqual([]);
    // Discover leaves that change out of the feature's tools, and asked by id it reads as absent.
    const { detail } = await discovered(readOnly, "Calendar on Test iPhone");
    expect(JSON.stringify(detail)).toContain("list_events");
    expect(JSON.stringify(detail)).not.toContain("create_event");
    const byId = (phone: typeof nowhere) =>
      readOnly.call("discover", { id: path(phone, "create_event") });
    expect(same(await byId(first), first, "create_event")).toBe(
      same(await byId(nowhere), nowhere, "create_event"),
    );
    expect(first.invocations).toHaveLength(0);
  });

  it("tells a connected agent when Opensteer is closed on the phone, or the phone is offline", async () => {
    const { first } = await calendarsAllowed();
    const agent = keep(await connectAgent(host, named(first, "read")));
    const away = "Test iPhone is not reachable. It works while Opensteer is open on it.";
    await first.disconnectStream();
    const closedThere = await agentPluginCall(agent, path(first));
    expect(closedThere.failure, JSON.stringify(closedThere.raw)).toBe(away);
    expect(await discoverReasons(agent, first, "list_events")).toEqual(
      saysEverywhere((closedThere.raw.structuredContent as { error: unknown }).error),
    );
    await first.close();
    await waitForCondition(
      async () =>
        (await machines(host)).find(({ id }) => id === first.deviceId)?.status === "offline",
    );
    const offline = await agentPluginCall(agent, path(first));
    expect(offline.failure, JSON.stringify(offline.raw)).toBe(away);
    expect(await discoverReasons(agent, first, "list_events")).toEqual(
      saysEverywhere((offline.raw.structuredContent as { error: unknown }).error),
    );
    expect(first.invocations).toHaveLength(0);
  });

  it("offers each feature with its rule, and stores a rule only for what the person chose", async () => {
    await start();
    const phone = keep(await connectPhone(host, (await mint(host, "features")).token));
    const deviceId = await host.store.requireSelfDeviceId(phone.runnerId);
    const shown = async () =>
      (
        await testRpcData(host.origin, "access.get", {}, { headers: host.ownerHeaders })
      ).devices.find((device) => device.deviceId === deviceId)!.features;
    const rules = () =>
      host.store.database
        .selectFrom("deviceRules")
        .select(["thing", "rule"])
        .where("deviceId", "=", deviceId)
        .where("rule", "is not", null)
        .orderBy("thing")
        .execute();
    const names: Feature[] = [...features];
    expect(await rules()).toEqual([]);
    expect(await shown()).toEqual(
      expect.arrayContaining(
        names.map((kind) => expect.objectContaining({ kind, decision: "ask", own: null })),
      ),
    );
    for (const kind of names) await choose(deviceId, kind, "allow");
    expect(await rules()).toEqual(names.toSorted().map((thing) => ({ thing, rule: "allow" })));
    for (const feature of await shown())
      if (feature.kind !== "screen") {
        expect(feature).toMatchObject({ decision: "allow", own: "allow" });
        expect(feature.offers.length).toBeGreaterThan(0);
      }
    // What iOS allows is the phone's to say, and Settings anywhere shows it as it changes.
    expect(new Set((await shown()).map(({ system }) => system))).toEqual(new Set([null]));
    phone.says({ photos: "limited", calendars: "write-only", contacts: "denied" });
    const system = async () =>
      Object.fromEntries((await shown()).map((feature) => [feature.kind, feature.system]));
    await vi.waitFor(async () =>
      expect(await system()).toMatchObject({
        screen: null,
        photos: "limited",
        location: null,
        calendar: "write-only",
        contacts: "denied",
      }),
    );
    phone.says({ contacts: "granted" });
    await vi.waitFor(async () =>
      expect(await system()).toMatchObject({ photos: "limited", contacts: "granted" }),
    );
  });

  it("says an iPhone that has not been updated needs it, once it was added", async () => {
    await start();
    const phone = keep(await connectPhone(host, (await mint(host, "older")).token));
    await phone.close();
    const refused = await refusal(
      host,
      {
        ...phone.descriptor,
        capabilities: ["builtin-plugins-v1"],
        modules: { integrations: { platform: "ios", protocolVersion: 2 } },
      },
      { privateKey: phone.primary.privateKey },
    );
    expect(refused.frames.find(({ type }) => type === "host.error")).toMatchObject({
      error: { reason: "iphone-app-outdated", message: "Update Opensteer on this iPhone." },
    });
    await vi.waitFor(async () =>
      expect((await machines(host)).find((m) => m.selfRunnerId === phone.runnerId)).toMatchObject({
        status: "needs-update",
        detail: "Update Opensteer on Test iPhone.",
      }),
    );
  });

  it("mints isolated immutable profiles and projects pending phones truthfully", async () => {
    await start();
    const minted = await mint(host, "iphone");
    expect(await mint(host, "iphone")).toEqual(minted);
    expect(Date.parse(minted.expiresAt) - Date.now()).toBeGreaterThan(590_000);
    expect(Date.parse(minted.expiresAt) - Date.now()).toBeLessThanOrEqual(600_000);
    expect(minted.pairing).toEqual(
      await testRpcData(host.origin, "agentPhone.target.get", {}, { headers: host.ownerHeaders }),
    );
    expect(
      await host.store.database
        .selectFrom("runnerEnrollments")
        .select(["deviceProfile", "allowedModules", "ownerUserId", "runnerKind"])
        .where("id", "=", minted.enrollmentId)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      deviceProfile: "iphone",
      allowedModules: ["browser", "integrations"],
      ownerUserId: host.ownerId,
      runnerKind: "local",
    });
    const pending = await machines(host);
    expect(pending.find(({ id }) => id === minted.enrollmentId)).toMatchObject({
      device: { form: "phone", platform: "ios" },
      computerUse: null,
      status: "pending",
    });
    const conflict = await command(host, {
      type: "runner.enrollment.createPhone",
      name: "Test iPhone",
      idempotencyKey: "iphone",
      access: phoneSetUpForAgents,
    });
    expect(conflict.status).toBe(409);
    await mint(host, "android-first", null);
    expect(
      (
        await command(host, {
          type: "runner.enrollment.createPhone",
          profile: "iphone",
          name: "Test iPhone",
          idempotencyKey: "android-first",
          access: phoneSetUpForAgents,
        })
      ).status,
    ).toBe(409);
    const phone = keep(await connectPhone(host, minted.token));
    expect(await host.store.runnerForAuthentication(phone.runnerId)).toMatchObject({
      deviceProfile: "iphone",
      allowedModules: ["browser", "integrations"],
    });
    expect((await machines(host)).find(({ id }) => id === phone.runnerId)).toMatchObject({
      device: { form: "phone", platform: "ios" },
      computerUse: null,
      name: "Test iPhone",
      status: "online",
    });
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "machine.rename",
        machineId: phone.runnerId,
        idempotencyKey: "rename-iphone",
        name: "Renamed iPhone",
      },
      { headers: host.ownerHeaders },
    );
    const reconnect = await connectPrimary(
      host.hostPort,
      { ...phone.descriptor, name: "Untrusted reconnect name", bootId: iphoneDescriptor().bootId },
      { privateKey: phone.primary.privateKey },
    );
    closers.unshift(async () => {
      reconnect.socket.close();
      await closed(reconnect.socket);
    });
    expect((await machines(host)).find(({ id }) => id === phone.runnerId)).toMatchObject({
      name: "Renamed iPhone",
      device: { form: "phone", platform: "ios" },
      computerUse: null,
    });
  });

  it("refuses profile mismatches before consumption and on every reconnect, preserving old profiles", async () => {
    await start();
    const minted = await mint(host, "profile-negative");
    const descriptor = iphoneDescriptor();
    const shell = { platform: "darwin", hostPublicKey: "" };
    const wrong = [
      { runnerKind: "managed" },
      { device: { form: "phone", platform: "android" } },
      { device: { form: "laptop", platform: "ios" } },
      { capabilities: ["browser-page-input-v1"] },
      { device: undefined },
      {
        modules: {
          integrations: { platform: "darwin", protocolVersion: 5, computerAppApprovals: true },
        },
      },
      { modules: { integrations: { platform: "android", protocolVersion: 4 } } },
      ...Object.entries({
        ownerViewVersion: 1,
        macWindowVideoVersion: 1,
        loginText: 1,
        passwordSignIn: 2,
      }).map(([field, version]) => ({
        modules: { integrations: { ...descriptor.modules.integrations, [field]: version } },
      })),
      {
        modules: {
          integrations: descriptor.modules.integrations,
          messaging: {
            capabilities: [
              {
                provider: channelProviderCatalog[0]!.provider,
                manifest: channelProviderCatalog[0]!,
                transportKinds: channelProviderCatalog[0]!.transportKinds,
              },
            ],
          },
        },
      },
      { modules: { integrations: descriptor.modules.integrations, shell } },
      {
        capabilities: [runEventsCapability],
        modules: {
          integrations: descriptor.modules.integrations,
          agents: {
            environmentIds: [createId("environment")],
            harnessDrivers: [],
            localStorage: {
              storageAuthorityId: `lsa_${randomUUID()}`,
              bindings: [],
              truncated: false,
            },
            workspaceBackings: ["local-directory"],
          },
        },
      },
      { modules: { integrations: { ...descriptor.modules.integrations, protocolVersion: 2 } } },
    ];
    // Schema-valid shell advertisement, so this tests profile admission too.
    const ssh = generateKeyPairSync("ed25519")
      .publicKey.export({ format: "der", type: "spki" })
      .subarray(-32);
    const field = (v: Buffer) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(v.length);
      return Buffer.concat([length, v]);
    };
    Object.assign(shell, {
      hostPublicKey: `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(ssh)]).toString("base64")}`,
    });
    for (const patch of wrong) {
      const attempted = { ...descriptor, ...patch };
      expect(RunnerDescriptorSchema.safeParse(attempted).success, JSON.stringify(patch)).toBe(true);
      const refused = await refusal(host, attempted, { token: minted.token });
      expect(refused.close.code).toBe(4003);
      expect(refused.frames.find(({ type }) => type === "host.error")).toMatchObject({
        error: {
          code: "forbidden",
          reason: patch === wrong.at(-1) ? "iphone-app-outdated" : mismatch,
        },
      });
      expect(
        (
          await host.store.database
            .selectFrom("runnerEnrollments")
            .select("consumedAt")
            .where("id", "=", minted.enrollmentId)
            .executeTakeFirstOrThrow()
        ).consumedAt,
      ).toBeNull();
    }
    const phone = keep(await connectPhone(host, minted.token, descriptor));
    for (const patch of wrong.slice(0, -1)) {
      expect(
        (
          await refusal(host, { ...descriptor, ...patch }, { privateKey: phone.primary.privateKey })
        ).frames.find(({ type }) => type === "host.error"),
      ).toMatchObject({ error: { reason: mismatch } });
    }
    for (const platform of ["android", "darwin"] as const) {
      const oldMint = await mint(host, `old-${platform}`, null);
      const oldDescriptor = RunnerDescriptorSchema.parse({
        ...iphoneDescriptor(),
        capabilities: [],
        device: {
          form: platform === "android" ? "phone" : "laptop",
          platform: platform === "android" ? "android" : "macos",
        },
        modules: { integrations: { platform, protocolVersion: platform === "android" ? 4 : 5 } },
      });
      const old = await connectPrimary(host.hostPort, oldDescriptor, { token: oldMint.token });
      closers.unshift(async () => {
        old.socket.close();
        await closed(old.socket);
      });
      // An older client's Android enrollment, redeemed by the screen helper, is that helper's.
      expect(await host.store.runnerForAuthentication(oldDescriptor.runnerId)).toMatchObject({
        deviceProfile: platform === "android" ? "android-screen" : null,
      });
      for (const patch of [{ device: descriptor.device }, { modules: descriptor.modules }]) {
        const spoofed = { ...oldDescriptor, ...patch };
        const fresh = await mint(host, `old-spoof-${platform}-${Object.keys(patch)[0]}`, null);
        for (const credentials of [{ token: fresh.token }, { privateKey: old.privateKey }]) {
          expect(
            (await refusal(host, spoofed, credentials)).frames.find(
              ({ type }) => type === "host.error",
            ),
          ).toMatchObject({ error: { reason: mismatch } });
        }
      }
      const before = await host.store.runnerForAuthentication(oldDescriptor.runnerId);
      const reconnected = await connectPrimary(
        host.hostPort,
        { ...oldDescriptor, bootId: iphoneDescriptor().bootId },
        { privateKey: old.privateKey },
      );
      closers.unshift(async () => {
        reconnected.socket.close();
        await closed(reconnected.socket);
      });
      expect(
        (await host.store.runnerForAuthentication(oldDescriptor.runnerId))!.connectionGeneration,
      ).toBe(before!.connectionGeneration + 1);
    }
  }, 120_000);

  it("requires the current Personal remote route at mint and admission", async () => {
    host = await startMachineAccessWireHost(database.url);
    closers.unshift(() => host.close());
    expect(
      (
        await testRpcRequest(
          host.origin,
          "agentPhone.target.get",
          {},
          { headers: host.ownerHeaders },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await command(host, {
          type: "runner.enrollment.createPhone",
          profile: "iphone",
          name: "Test iPhone",
          idempotencyKey: "off",
        })
      ).status,
    ).toBe(403);
    await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "private",
      routeOrigin: "https://personal-iphone.example.test",
    });
    const minted = await mint(host, "personal");
    expect(minted.pairing.hostUrl).toBe("https://personal-iphone.example.test");
    await configurePersonalRemoteAccess(host, { schemaVersion: 1, mode: "off", routeOrigin: null });
    expect(
      (await refusal(host, iphoneDescriptor(), { token: minted.token })).frames.find(
        ({ type }) => type === "host.error",
      ),
    ).toMatchObject({ error: { reason: "personal-remote-access-off" } });
    expect(
      (
        await host.store.database
          .selectFrom("runnerEnrollments")
          .select("consumedAt")
          .where("id", "=", minted.enrollmentId)
          .executeTakeFirstOrThrow()
      ).consumedAt,
    ).toBeNull();
    await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "private",
      routeOrigin: "https://personal-iphone.example.test",
    });
    keep(await connectPhone(host, minted.token));
  });

  it("runs no plugin server on a phone, and closes a removed phone's connection for good", async () => {
    await start();
    const phone = keep(await connectPhone(host, (await mint(host, "removal")).token));
    // The computer hub refuses the launch, and the publish leaves no plugin and no place behind.
    const refused = await command(host, {
      type: "plugins.publish",
      idempotencyKey: "iphone-plugin-server-refused",
      name: "iPhone refusal fixture",
      parts: {
        server: {
          kind: "launch",
          launch: { command: "node", args: [] },
          targetDeviceId: await host.store.requireSelfDeviceId(phone.runnerId),
        },
      },
    });
    expect(await refused.json()).toEqual({
      ok: false,
      error: { code: "conflict", message: pluginServersPhoneReason, retryable: false },
    });
    expect(await host.store.database.selectFrom("pluginServers").selectAll().execute()).toEqual([]);
    expect(
      await host.store.database
        .selectFrom("plugins")
        .select("id")
        .where("name", "=", "iPhone refusal fixture")
        .execute(),
    ).toEqual([]);
    const revoked = waitForClose(phone.primary.socket);
    await revokeMachine(host, { runnerId: phone.runnerId, key: "iphone-revoke" });
    expect((await revoked).code).toBe(4010);
    const removed = await refusal(host, phone.descriptor, { privateKey: phone.primary.privateKey });
    expect(removed.close.code).toBe(4010);
    expect(removed.frames).toEqual([]);
  }, 120_000);

  it("checks access and arguments for a task, and loses a write once without sending it again or to another phone", async () => {
    const { caller, first, second } = await calendarsAllowed("all");
    const run = await dispatchCallerRun(host, caller, {
      key: "iphone-gateway",
      title: "Calendar on iPhone",
    });
    closers.unshift(() => run.complete());
    const gateway = keep(await integrationGateway(run.integrationTools));
    expect((await pluginCall(gateway, path(first), {})).value).toEqual({ calendars: [] });
    for (const args of [
      { start: "nonsense", end: "2026-10-29" },
      { start: "2026-10-28" },
      { start: "2026-10-28", end: "2026-10-29", unknown: true },
    ])
      expect((await pluginCall(gateway, path(first, "list_events"), args)).raw.isError).toBe(true);
    expect(first.invocations).toHaveLength(1);
    await choose(first.deviceId, "calendar", "allow", "readOnly");
    expect((await pluginCall(gateway, path(first, "create_event"), dentist)).raw).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "access_denied",
          access: {
            because: "tools",
            tool: "create_event",
            target: { kind: "calendar", deviceId: first.deviceId },
          },
          message: "Calendar on Test iPhone allows reading only.",
        },
      },
    });
    expect(first.invocations).toHaveLength(1);
    await choose(first.deviceId, "calendar", "allow", "all");
    first.dropWriteAnswer = true;
    const lost = await pluginCall(gateway, path(first, "create_event"), dentist);
    expect(lost.failure).toBe(
      "Test iPhone did not confirm this. Check whether it happened before trying again.",
    );
    await first.reconnect();
    await first.heartbeat();
    expect(creates(first)).toBe(1);
    expect(second.invocations).toEqual([]);
    await first.disconnectStream();
    // Its tools stay listed while Opensteer is closed on it; the call says what to do.
    const away = await gateway.call("plugin_search", { query: "list calendars Test iPhone" });
    expect(JSON.stringify(away)).toContain(JSON.stringify(path(first)).slice(1, -1));
    expect((await pluginCall(gateway, path(first), {})).failure).toBe(
      "Test iPhone is not reachable. It works while Opensteer is open on it.",
    );
    expect(second.invocations).toEqual([]);
  }, 120_000);

  it("asks the person in the task for what iOS keeps off, and runs the same call once it is on", async () => {
    const { caller, first } = await calendarsAllowed("all");
    const run = await dispatchCallerRun(host, caller, { key: "iphone-ask", title: "Calendar" });
    closers.unshift(() => run.complete());
    const gateway = keep(await integrationGateway(run.integrationTools));
    await permissionMissing(first);
    const calling = pluginCall(gateway, path(first), {});
    await waitForCondition(async () => (await waitingRequests()).length === 1);
    const request = await host.store.requests.get((await waitingRequests())[0]!.id);
    expect(request).toMatchObject({
      presentation: { title: "Calendar is off on Test iPhone" },
      settlement: {
        subjectKind: "device-needs",
        deviceId: first.deviceId,
        needs: [{ kind: "os-permission", permission: "calendars", state: "requestable" }],
      },
    });
    expect(first.invocations).toEqual([]);
    // Only the phone can turn it on. It says so, and the call that waited goes on.
    first.says({ calendars: "granted" });
    expect(await calling).toMatchObject({ value: { calendars: [] } });
    expect(first.invocations).toHaveLength(1);
    expect(await waitingRequests()).toEqual([]);

    // A Calendar iOS opens only for adding takes a new event without asking for more.
    first.says({ calendars: "write-only" });
    await waitForCondition(
      async () =>
        (await machines(host)).find((machine) => machine.selfRunnerId === first.runnerId)?.facts
          ?.permissions.calendars === "write-only",
    );
    await pluginCall(gateway, path(first, "create_event"), dentist);
    expect(creates(first)).toBe(1);
    expect(await waitingRequests()).toEqual([]);
  }, 120_000);
});

async function command(host: MachineAccessWireHost, input: unknown, headers = host.ownerHeaders) {
  return testRpcRequest(
    host.origin,
    "commands.dispatch",
    hostApi["commands.dispatch"].payload.parse(input),
    {
      headers,
    },
  );
}
/**
 * What phone setup sends: the person's app choices turn on "Let agents use" (a new phone starts
 * off), with Screen & apps allowed.
 */
const phoneSetUpForAgents = { use: true, browser: true, apps: true, files: false } as const;
async function mint(
  host: MachineAccessWireHost,
  idempotencyKey: string,
  profile: "iphone" | null = "iphone",
  name = "Test iPhone",
) {
  const minted = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "runner.enrollment.createPhone",
      idempotencyKey,
      name,
      access: phoneSetUpForAgents,
      ...(profile ? { profile } : {}),
    },
    { headers: host.ownerHeaders },
  );
  if (minted.type !== "runner.enrollment.createPhone") throw new Error("Wrong command");
  return minted;
}
async function machines(host: MachineAccessWireHost) {
  return (await testRpcData(host.origin, "machines.list", {}, { headers: host.ownerHeaders }))
    .machines;
}
function iphoneDescriptor(): RunnerDescriptor {
  return RunnerDescriptorSchema.parse({
    bootId: `rbt_${randomUUID()}`,
    capabilities: ["builtin-plugins-v1", runnerDeviceFactsCapability],
    device: { form: "phone", platform: "ios" },
    modules: {
      integrations: { platform: "ios", protocolVersion: iphoneIntegrationsProtocolVersion },
    },
    name: "Test iPhone",
    runnerId: createId("runner"),
    runnerKind: "local",
    runtimeVersion: "scripted-iphone",
  });
}
async function connectPhone(
  host: MachineAccessWireHost,
  token: string,
  descriptor = iphoneDescriptor(),
) {
  const socket = new WebSocket(`ws://127.0.0.1:${host.hostPort}/internal/v1/runners`);
  const welcomed = waitForMessage(socket, (frame) => frame.type === "host.welcome");
  const primary = await connectPrimary(host.hostPort, descriptor, { token }, socket);
  expect(await welcomed).toMatchObject({ allowedModules: ["integrations"] });
  let stream: Awaited<ReturnType<typeof openAuxiliaryStream>>;
  const invocations: { operation: string }[] = [];
  const frames: string[] = [];
  const phone = {
    primary,
    descriptor,
    runnerId: descriptor.runnerId,
    invocations,
    frames,
    dropWriteAnswer: false,
    async disconnectStream() {
      if (stream.socket.readyState === WebSocket.CLOSED) return;
      stream.socket.close();
      await closed(stream.socket);
    },
    async close() {
      await phone.disconnectStream();
      if (primary.socket.readyState !== WebSocket.CLOSED) {
        primary.socket.close();
        await closed(primary.socket);
      }
    },
    async heartbeat() {
      const renewed = waitForMessage(
        stream.socket,
        (message) => message.type === "host.auxiliary.lease-renewed",
      );
      stream.socket.send(
        JSON.stringify({
          ...stream.fence,
          sentAt: new Date().toISOString(),
          type: "runner.auxiliary.heartbeat",
        }),
      );
      await renewed;
    },
    /** What iOS allows now. */
    says(permissions: DevicePermissionsMap) {
      primary.socket.send(
        JSON.stringify({ ...primary.fence, facts: { permissions }, type: "runner.device.facts" }),
      );
    },
    async reconnect() {
      stream = await openAuxiliaryStream(host.hostPort, primary, "integrations");
      answerPhonePlugins(
        stream,
        ({ tool }) => {
          invocations.push({ operation: tool });
          if (phone.dropWriteAnswer && tool === "create_event") stream.socket.close();
          return tool === "list_calendars" ? { calendars: [] } : { events: [], nextCursor: null };
        },
        frames,
      );
    },
  };
  try {
    await phone.reconnect();
    return phone;
  } catch (error) {
    await phone.close();
    throw error;
  }
}
async function refusal(
  host: MachineAccessWireHost,
  descriptor: unknown,
  credentials: { token: string } | { privateKey: KeyObject },
) {
  const socket = new WebSocket(`ws://127.0.0.1:${host.hostPort}/internal/v1/runners`);
  const frames: { type: string; [key: string]: unknown }[] = [];
  const ended = waitForClose(socket, "the Host to refuse the Runner's profile");
  void ended.catch(() => undefined);
  try {
    const challenge = RunnerChallengeSchema.parse(
      await waitForMessage(socket, (frame) => frame.type === "host.challenge"),
    );
    socket.on("message", (raw) => {
      frames.push(JSON.parse(raw.toString()) as { type: string });
    });
    if ("token" in credentials) {
      const keys = generateKeyPairSync("ed25519");
      const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
      const credential = {
        enrollmentToken: credentials.token,
        kind: "host-enrollment-token" as const,
      };
      socket.send(
        JSON.stringify({
          type: "runner.enroll",
          proofFormatVersion: 2,
          descriptor,
          challengeId: challenge.challengeId,
          publicKeyPem,
          credential,
          signature: createRunnerEnrollmentSignature(keys.privateKey, {
            challenge,
            descriptor,
            credential,
            publicKeyPem,
          }),
        }),
      );
    } else
      socket.send(
        JSON.stringify({
          type: "runner.authenticate",
          proofFormatVersion: 2,
          descriptor,
          challengeId: challenge.challengeId,
          signature: createRunnerAuthenticationSignature(credentials.privateKey, {
            challenge,
            descriptor,
          }),
        }),
      );
    return { frames, close: await ended };
  } finally {
    if (socket.readyState !== WebSocket.CLOSED) {
      const closing = waitForClose(socket, "the refused Runner socket to terminate");
      socket.terminate();
      await closing;
    }
  }
}
