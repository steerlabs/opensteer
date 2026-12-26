import { ofNoCompany } from "@opensteer/database/test-support/company";
import {
  accessRuleWidens,
  type DeviceId,
  type DevicePermissionState,
  type RunnerId,
  type ToolScope,
} from "@opensteer/core";
import {
  accessSubject,
  AgentConnectionStore,
  ChannelStore,
  connectionGrantsAsHeld,
  coveredPluginServers,
  createDatabase,
  migrateToLatest,
  OpensteerStore,
  PluginAgentStore,
  PluginServerStore,
  PluginStore,
  setAccessRule,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { pluginPartsTestMigrationProvider } from "@opensteer/database/test-support/migrations";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { createChannelId } from "@opensteer/channel-core";
import { createIntegrationId } from "@opensteer/integration-core";
import { sql } from "kysely";
import { expect, it, vi, type TestContext } from "vitest";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import { ComputerMcpSessionError } from "../../computer-apps/computer-app-hub.js";
import { pluginAccessView } from "../../access/plugin-access-view.js";
import { HostProviders, type HostProvidersOptions } from "../host-providers.js";
import { PluginAuthority } from "../plugin-authority.js";
import { PluginCatalogue } from "../plugin-catalogue.js";
import { PluginExecutions } from "../plugin-executions.js";
import type { PluginHosting } from "../plugin-hosting.js";
import type { PluginService } from "../plugin-service.js";
import {
  addMac,
  appLaunch,
  calendarTools,
  FakeMacs,
  macPluginParts,
  refusal,
  stageMacPlugin,
  text,
} from "./mac-app.test-support.js";
import type { ServerToolCall } from "./server-mcp.js";

/** The Home does these by itself, in the time a busy computer gives it. */
const waitFor: typeof vi.waitFor = (look, options = 20_000) => vi.waitFor(look, options);

const tools = calendarTools;
type Saved = {
  readonly rule?: "allow" | "ask" | "refuse";
  readonly tools?: ToolScope;
};
const only = (...names: string[]): ToolScope => ({ kind: "selected", names });

async function fixture(test: TestContext, options: Parameters<typeof macPluginParts>[2] = {}) {
  const clone = await cloneTestDatabase("host");
  const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  test.onTestFinished(async () => {
    await database.destroy();
    await clone.drop();
  });
  await migrateToLatest(database, pluginPartsTestMigrationProvider());
  const home = await seedPersonalFixture(database, "/tmp/mac-app-fixture");
  const owner = home.userId;
  const { deviceId } = await database
    .selectFrom("deviceDrivers")
    .select("deviceId")
    .where("runnerId", "=", home.runnerId)
    .where("role", "=", "self")
    .executeTakeFirstOrThrow();
  await database
    .updateTable("devices")
    .set({ platform: "macos" })
    .where("id", "=", deviceId)
    .execute();
  const store = new PluginServerStore(database);
  const plugins = new PluginStore(database);
  const macs = new FakeMacs(tools);
  const part = macPluginParts(database, macs, options);
  test.onTestFinished(() => part.close());

  let pluginId: string | undefined;
  async function publish(
    build: number,
    target: DeviceId = deviceId,
    documentTools = tools,
    permissions: readonly string[] = [],
  ) {
    const published = await stageMacPlugin(database, part, {
      owner,
      deviceId: target,
      pluginId,
      build,
      tools: documentTools,
      permissions,
    });
    pluginId = published.pluginId;
    // As the publisher does: committed, each connected Mac is told to look.
    const commit = async () => {
      const { version } = await published.commit();
      await part.converge(owner, published.pluginId, version);
    };
    return { ...published, commit };
  }
  async function install(build = 1, target?: DeviceId) {
    const { commit } = await publish(build, target);
    await commit();
    return pluginId!;
  }
  const placement = async (runnerId: RunnerId = home.runnerId) =>
    (await store.forComputer(owner, pluginId!, runnerId))!;
  async function call(name: string, input: Partial<ServerToolCall> = {}, runnerId?: RunnerId) {
    const { installationId } = await placement(runnerId);
    const server = (await part.generation(owner, installationId))!;
    return part.mcp.call({
      server,
      name,
      arguments: {},
      subject: { kind: "person" },
      authorize: async () => {},
      effect: name === "list_events" ? "read" : "write",
      ...input,
    });
  }
  const attempts = () =>
    database
      .selectFrom("pluginServerAttempts")
      .select(["id", "connectionId", "generation", "terminalEvidenceAt", "contactLostAt"])
      .orderBy("createdAt")
      .execute();
  const otherMac = () => addMac(database, home.runnerId, "Other Mac");
  const setPolicy = (policy: object, id = deviceId) =>
    database
      .updateTable("devices")
      .set({ accessPolicy: sql`access_policy || ${JSON.stringify(policy)}::jsonb` })
      .where("id", "=", id)
      .execute();
  let saves = 0;
  /** As the person saves it on the plugin's page. */
  const saveRule = async (
    source: { readonly kind: "plugin" } | { readonly kind: "device"; readonly deviceId: DeviceId },
    saved: Saved,
  ) => {
    const command = {
      type: "access.set" as const,
      change: { kind: "plugin" as const, pluginId: pluginId!, source, ...saved },
      idempotencyKey: `save-${saves++}`,
    };
    await setAccessRule(database, command, {
      ownerUserId: owner,
      identity: {
        type: command.type,
        idempotencyKey: command.idempotencyKey,
        requestedBy: owner,
        authoritySource: { kind: "person" },
        request: command,
      },
    });
  };
  /** Where an agent that was given the plugin reaches it. */
  const reaches = async () => {
    const [held] = await connectionGrantsAsHeld(database, owner, [
      {
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: pluginId! },
            access: "read-write",
          },
        ],
      },
    ]);
    return coveredPluginServers(held!).map((part) => part.installationId ?? part.pluginId);
  };
  /** The plugin as its page reads it, of a Home that has read no catalog yet. */
  const page = async () =>
    (await new PluginCatalogue({
      plugins,
      server: part,
      hosting: {} as PluginHosting,
      settings: new PluginAgentStore(database),
      accounts: async () => new Map(),
    }).row(owner, pluginId!))!;
  /** The chosen version a Mac refused, as the plugin's page shows it beside that Mac. */
  const refusal = async (at: DeviceId = deviceId) =>
    (await page()).summary.server!.installations.find((place) => place.deviceId === at)!.refusal;
  return {
    database,
    home,
    owner,
    deviceId,
    store,
    plugins,
    macs,
    part,
    publish,
    install,
    placement,
    call,
    attempts,
    otherMac,
    setPolicy,
    saveRule,
    reaches,
    page,
    refusal,
  };
}

it("keeps the version of a Mac that is offline during an update, and takes the new one over when it connects", async (test) => {
  const f = await fixture(test);
  const pluginId = await f.install(1);
  const [, writes] = tools;
  await (await f.publish(2, undefined, [writes!])).commit();
  // The version that works there is what is listed, held by agents and called.
  expect(await f.placement()).toMatchObject({
    version: 1,
    activeVersion: 2,
    desiredState: "running",
    lastError: null,
    staged: null,
    descriptor: { kind: "app", launch: { build: 1 } },
  });
  expect((await f.store.tools(f.owner, pluginId)).map(({ name }) => name)).toEqual([
    "create_event",
    "list_events",
  ]);
  expect(await f.refusal()).toBeNull();
  expect((await f.page()).summary).toMatchObject({ version: 1, chosenVersion: 2 });

  f.macs.tools = [writes!];
  f.macs.connect(f.home.runnerId);
  await f.part.recover();
  await f.part.reconcile(f.home.runnerId);
  await waitFor(async () => expect(await f.placement()).toMatchObject({ version: 2 }));
  expect(await f.placement()).toMatchObject({
    lastError: null,
    staged: null,
    descriptor: { launch: { build: 2 } },
  });
  expect((await f.store.tools(f.owner, pluginId)).map(({ name }) => name)).toEqual([
    "create_event",
  ]);
  expect(f.macs.prepared).toMatchObject([{ launch: appLaunch(2) }]);
  expect(f.macs.opened).toMatchObject([{ launch: appLaunch(2) }]);
  // The session it opened to take over is the one the first call uses.
  await f.call("create_event");
  expect(f.macs.opened).toHaveLength(1);
});

it.for([
  ["digest", "Opensteer Calendar could not be downloaded on this Mac. Check its connection."],
  ["signer", "Opensteer Calendar was not installed on this Mac. It is not Opensteer’s."],
])(
  "goes on answering from the version that works when the next one has another %s, and takes the one after that by itself",
  async ([, message], test) => {
    const f = await fixture(test);
    const pluginId = await f.install(1);
    f.macs.connect(f.home.runnerId);
    await f.call("list_events");
    f.macs.refuses = ({ build }) => (build === 2 ? message : undefined);
    await f.install(2);
    // In the Mac's own words, which are for a person.
    await waitFor(async () => expect(await f.refusal()).toEqual({ version: 2, reason: message }));
    // Its session was not even interrupted, and nothing says that it does not work.
    expect(await f.placement()).toMatchObject({ version: 1, lastError: null, staged: null });
    expect(f.macs.closed).toEqual([]);
    await f.call("create_event");
    expect(f.macs.opened).toMatchObject([{ launch: appLaunch(1) }]);
    expect(await f.store.tools(f.owner, pluginId)).toHaveLength(2);
    expect(await f.reaches()).toEqual([pluginId]);
    expect((await f.page()).summary).toMatchObject({
      version: 1,
      server: { installations: [{ version: 1, state: "running", lastError: null }] },
    });

    await f.install(3);
    await waitFor(async () => expect(await f.placement()).toMatchObject({ version: 3 }));
    expect(await f.refusal()).toBeNull();
    await f.call("list_events");
    expect(f.macs.opened).toMatchObject([{ launch: appLaunch(1) }, { launch: appLaunch(3) }]);
    expect(f.macs.overlapped).toBe(false);
  },
);

it("puts the working app back when the next one is checked and then does not start, or is not its document's", async (test) => {
  const f = await fixture(test);
  await f.install(1);
  f.macs.connect(f.home.runnerId);
  await f.call("list_events");
  const back = async (version: number, reason: string) => {
    await waitFor(async () => expect(await f.refusal()).toEqual({ version, reason }));
    await waitFor(() => expect(f.macs.opened.at(-1)).toMatchObject({ launch: appLaunch(1) }));
    expect(await f.placement()).toMatchObject({ version: 1, lastError: null, staged: null });
    expect(await f.call("create_event")).toMatchObject(text("create_event").result);
  };
  f.macs.refuses = ({ build, step }) =>
    build === 2 && step === "open" ? "Opensteer Calendar did not start on this Mac." : undefined;
  await f.install(2);
  await back(2, "Opensteer Calendar did not start on this Mac.");
  expect(f.macs.opened).toMatchObject([{ launch: appLaunch(1) }, { launch: appLaunch(1) }]);

  await (await f.publish(3, undefined, [tools[0]!])).commit();
  await back(3, "Opensteer Calendar can do other things than the catalog says.");
  expect(f.macs.opened.map(({ launch }) => launch)).toMatchObject(
    [1, 1, 3, 1].map((build) => appLaunch(build)),
  );
  expect(f.macs.overlapped).toBe(false);
  // Every session it opened on the way was seen to end, but the one that answers.
  expect((await f.attempts()).filter((attempt) => !attempt.terminalEvidenceAt)).toHaveLength(1);
});

it("lets each of two Macs take a version over by itself, and one refuse it", async (test) => {
  const f = await fixture(test);
  const pluginId = await f.install(1);
  const other = await f.otherMac();
  await f.part.install({
    owner: f.owner,
    pluginId,
    deviceId: other.deviceId,
    command: {
      type: "plugins.server.install",
      pluginId,
      deviceId: other.deviceId,
      idempotencyKey: "other",
    },
  });
  for (const runnerId of [f.home.runnerId, other.runnerId]) {
    f.macs.connect(runnerId);
    await f.call("list_events", {}, runnerId);
  }
  f.macs.refuses = ({ build, runnerId }) =>
    build === 2 && runnerId === other.runnerId ? "It is not Opensteer’s." : undefined;
  await f.install(2);
  await waitFor(async () => {
    expect(await f.placement()).toMatchObject({ version: 2 });
    expect(await f.refusal(other.deviceId)).toEqual({
      version: 2,
      reason: "It is not Opensteer’s.",
    });
  });
  // Nothing is said of the Mac that took it.
  expect(await f.refusal()).toBeNull();
  expect(await f.placement(other.runnerId)).toMatchObject({ version: 1, lastError: null });
  expect(await f.store.tools(f.owner)).toHaveLength(4);
  expect(await f.reaches()).toHaveLength(2);
  const { summary } = await f.page();
  expect(summary.version).toBe(2);
  expect(
    new Map(summary.server!.installations.map(({ deviceId, version }) => [deviceId, version])),
  ).toEqual(
    new Map([
      [f.deviceId, 2],
      [other.deviceId, 1],
    ]),
  );
  for (const [runnerId, build] of [
    [f.home.runnerId, 2],
    [other.runnerId, 1],
  ] as const) {
    await f.call("create_event", {}, runnerId);
    expect(f.macs.opened.findLast((session) => session.runnerId === runnerId)).toMatchObject({
      launch: appLaunch(build),
    });
  }

  // Asked again, as the updater does with each look at the catalog, it takes it.
  f.macs.refuses = undefined;
  await f.part.converge(f.owner, pluginId, 2);
  await waitFor(async () =>
    expect(await f.placement(other.runnerId)).toMatchObject({ version: 2 }),
  );
  expect(await f.refusal(other.deviceId)).toBeNull();
  expect(f.macs.overlapped).toBe(false);
});

it("shows two Macs on two versions each with its own tools, marks, limits and permissions", async (test) => {
  const f = await fixture(test);
  const { commit, pluginId } = await f.publish(1, undefined, undefined, ["calendars"]);
  await commit();
  const other = await f.otherMac();
  const command = { pluginId, deviceId: other.deviceId, idempotencyKey: "other" };
  await f.part.install({
    owner: f.owner,
    pluginId,
    deviceId: other.deviceId,
    command: { type: "plugins.server.install", ...command },
  });
  // Version 2 lists events by marking them read, has another tool, and asks for one thing more.
  const [lists, creates] = tools;
  const next = [
    { ...lists!, annotations: { readOnlyHint: false } },
    { ...creates!, name: "delete_event" },
  ];
  const second = await f.publish(2, undefined, next, ["calendars", "contacts"]);
  f.macs.connect(f.home.runnerId);
  f.macs.tools = next;
  await second.commit();
  await waitFor(async () => expect(await f.placement()).toMatchObject({ version: 2 }));
  expect(await f.placement(other.runnerId)).toMatchObject({ version: 1 });
  // The person limits the whole plugin to these two and the other Mac to reading.
  await f.saveRule({ kind: "plugin" }, { tools: only("list_events", "create_event") });
  await f.saveRule({ kind: "device", deviceId: other.deviceId }, { tools: { kind: "readOnly" } });

  const [view] = await pluginAccessView(f.database, f.owner, null);
  const at = (deviceId: DeviceId) =>
    view!.sources.find(({ source }) => source.kind === "device" && source.deviceId === deviceId)!;
  const names = (offers: { name: string; readOnly: boolean }[] | null) =>
    offers!.map(({ name, readOnly }) => [name, readOnly]);
  expect(names(at(f.deviceId).offers)).toEqual([
    ["delete_event", false],
    ["list_events", false],
  ]);
  expect(names(at(other.deviceId).offers)).toEqual([
    ["create_event", false],
    ["list_events", true],
  ]);
  // There it only reads, so it stays within Read-only, whatever the newer version made of it.
  expect(at(other.deviceId).tools).toEqual({ kind: "selected", names: ["list_events"] });
  // For every computer together a tool reads only where it does on each.
  expect(new Map(view!.tools!.map(({ name, readOnly }) => [name, readOnly]))).toEqual(
    new Map([
      ["create_event", false],
      ["delete_event", false],
      ["list_events", false],
    ]),
  );
  const { installations } = (await f.page()).summary.server!;
  expect(
    new Map(
      installations.map(({ deviceId, permissions }) => [
        deviceId,
        permissions.map(({ permission }) => permission),
      ]),
    ),
  ).toEqual(
    new Map([
      [f.deviceId, ["calendars", "contacts"]],
      [other.deviceId, ["calendars"]],
    ]),
  );
});

it("calls the app of the computer the person names, at the version there, and names the choices", async (test) => {
  const f = await fixture(test);
  const pluginId = await f.install(1);
  const other = await f.otherMac();
  const added = { pluginId, deviceId: other.deviceId, idempotencyKey: "other" };
  await f.part.install({
    owner: f.owner,
    pluginId,
    deviceId: other.deviceId,
    command: { type: "plugins.server.install", ...added },
  });
  for (const runnerId of [f.home.runnerId, other.runnerId]) f.macs.connect(runnerId);
  // One Mac took version 2 over, the other could not.
  f.macs.refuses = ({ build, runnerId }) =>
    build === 2 && runnerId === other.runnerId ? "It is not Opensteer’s." : undefined;
  await f.install(2);
  await waitFor(async () => {
    expect(await f.placement()).toMatchObject({ version: 2 });
    expect(await f.refusal(other.deviceId)).toMatchObject({ version: 2 });
  });

  const store = new OpensteerStore(f.database);
  const records = new PluginAgentStore(f.database);
  const authority = new PluginAuthority({ store, settings: records, owner: async () => f.owner });
  const providers = new HostProviders({
    devices: {} as HostProvidersOptions["devices"],
    servers: f.part,
    serverStore: f.store,
    plugins: f.plugins,
    authority,
  });
  const executions = new PluginExecutions({
    store,
    records,
    authority,
    service: {} as PluginService,
    localServerTool: (...input) => providers.ownerServerTool(...input),
    onError: (error) => {
      throw error;
    },
  });
  const call = (
    tool: string,
    more: { deviceId?: DeviceId; version?: number; key?: string } = {},
  ) => {
    const { key = tool, ...at } = more;
    return executions.callOwner(f.owner, {
      pluginId,
      tool,
      input: {},
      idempotencyKey: key,
      ...at,
    });
  };
  const openOn = (runnerId: RunnerId) =>
    f.macs.opened.findLast((session) => session.runnerId === runnerId);
  await expect(call("list_events")).rejects.toThrow(
    new RegExp(`Choose one.*${f.deviceId}.*Other Mac is ${other.deviceId}`, "u"),
  );
  expect(f.macs.calls).toEqual([]);

  expect(await call("list_events", { deviceId: other.deviceId })).toMatchObject({
    version: 1,
    result: { status: "completed" },
  });
  expect(openOn(other.runnerId)).toMatchObject({ launch: appLaunch(1) });
  expect(await call("list_events", { deviceId: f.deviceId })).toMatchObject({ version: 2 });
  expect(openOn(f.home.runnerId)).toMatchObject({ launch: appLaunch(2) });

  // A change is made once, where it was asked for, and its receipt says by which version.
  const change = { deviceId: other.deviceId, key: "change" };
  const receipt = await call("create_event", change);
  expect(receipt).toMatchObject({ version: 1, result: { status: "completed" } });
  expect(await call("create_event", change)).toEqual(receipt);
  await expect(call("create_event", { ...change, deviceId: f.deviceId })).rejects.toThrow(
    /used with different inputs/,
  );
  // Asked of a version that computer is not on, it is not there.
  await expect(call("create_event", { ...change, key: "newer", version: 2 })).rejects.toMatchObject(
    {
      code: "not_found",
    },
  );
  expect(f.macs.calls.map(({ name }) => name)).toEqual([
    "list_events",
    "list_events",
    "create_event",
  ]);
});

it("names to the chat channel the version its Mac is on, and says when that changes", async (test) => {
  const tookOver = vi.fn<(runnerId: RunnerId) => void>();
  const f = await fixture(test, { tookOver });
  const { runnerId } = f.home;
  await f.install(1);
  const { installationId } = await f.placement();
  const channels = new ChannelStore(f.database);
  const channel = createIntegrationId("connection");
  await sql`insert into channel_connections(id,owner_user_id,provider,connection_method,status,display_name,capabilities,runner_id,transport_kind,plugin_installation_id)
    values(${channel},${f.owner},'imessage','computer','connected','Messages','[]',${runnerId},'computer',${installationId})`.execute(
    f.database,
  );
  await sql`insert into channel_accounts(id,connection_id,provider,external_account_id,display_name,routing_mode,status,metadata)
    values(${createChannelId("account")},${channel},'imessage','me','iMessage','dedicated','connected','{}')`.execute(
    f.database,
  );
  const named = async () => {
    const [assigned] = await channels.assignedRuntimeConnections(runnerId);
    // What a new channel is set up with is the same.
    expect(await channels.messagesApp(installationId)).toEqual(assigned!.app);
    return assigned!.app;
  };
  f.macs.connect(runnerId);
  f.macs.refuses = ({ build }) => (build === 2 ? "It is not Opensteer’s." : undefined);
  await f.install(2);
  await waitFor(async () => expect(await f.refusal()).toMatchObject({ version: 2 }));
  expect(await named()).toEqual(appLaunch(1));
  expect(tookOver).not.toHaveBeenCalled();

  await f.install(3);
  await waitFor(() => expect(tookOver).toHaveBeenCalledExactlyOnceWith(runnerId));
  expect(await named()).toEqual(appLaunch(3));
});

it("works with a newer app that another Home put on the Mac for as long as it still does what is asked", async (test) => {
  const outdated = vi.fn();
  const f = await fixture(test, { outdated });
  const pluginId = await f.install(1);
  f.macs.connect(f.home.runnerId);
  f.macs.inPlace = 2;
  f.macs.tools = [...tools, { ...tools[1]!, name: "delete_event" }];
  await f.call("list_events");
  await f.call("create_event");
  // What only the newer one can do is no tool here: nobody chose anything about it.
  expect((await f.store.tools(f.owner, pluginId)).map(({ name }) => name)).toEqual([
    "create_event",
    "list_events",
  ]);
  expect(await f.placement()).toMatchObject({ version: 1, lastError: null });
  expect(outdated).not.toHaveBeenCalled();

  // Another change to a tool, and it is not the one the person allowed.
  f.macs.quit();
  f.macs.tools = [{ ...tools[0]!, annotations: { readOnlyHint: false } }, tools[1]!];
  const said = /Another Opensteer on this Mac uses a newer version of Opensteer Calendar/;
  await expect(f.call("list_events")).rejects.toThrow(said);
  expect(await f.placement()).toMatchObject({ lastError: expect.stringMatching(said) });
  // It looks for the newer version itself, and works again with it.
  expect(outdated).toHaveBeenCalledOnce();
  await (await f.publish(2, undefined, f.macs.tools)).commit();
  await waitFor(async () => expect(await f.placement()).toMatchObject({ version: 2 }));
  expect(await f.placement()).toMatchObject({ lastError: null });
  await f.call("create_event");

  // The same tools of its own build stay the only ones it takes.
  f.macs.quit();
  f.macs.inPlace = undefined;
  f.macs.tools = [...f.macs.tools, { ...tools[1]!, name: "delete_event" }];
  await expect(f.call("create_event")).rejects.toThrow(/install it again to repair it/);
});

it.for([1, "2-old", ""])(
  "takes no app that says it is %j for version 2 of it",
  async (inPlace, test) => {
    const f = await fixture(test);
    await f.install(2);
    f.macs.connect(f.home.runnerId);
    f.macs.inPlace = inPlace;
    await expect(f.call("list_events")).rejects.toThrow(/is not the version this plugin installed/);
    expect(f.macs.calls).toEqual([]);
    // The right one answers again, and nothing else was needed.
    f.macs.inPlace = undefined;
    await f.call("list_events");
  },
);

it("ends nobody's work more than three times for a version that does not work once it is in place", async (test) => {
  const f = await fixture(test);
  const pluginId = await f.install(1);
  f.macs.connect(f.home.runnerId);
  await f.call("list_events");
  f.macs.refuses = ({ build, step }) =>
    build === 2 && step === "open" ? "Opensteer Calendar did not start on this Mac." : undefined;
  await f.install(2);
  /** Each try ends the session of version 1, and opens it again. */
  const tried = (times: number) =>
    waitFor(async () => {
      expect(await f.refusal()).toMatchObject({ version: 2 });
      expect(f.macs.prepared).toHaveLength(times);
      expect(f.macs.opened).toHaveLength(times + 1);
    });
  await tried(1);
  for (const times of [2, 3, 3, 3]) {
    await f.part.converge(f.owner, pluginId, 2);
    await tried(times);
  }
  // The person may ask for one more, by choosing it again.
  await f.part.choose(f.owner, pluginId, 2);
  await tried(4);
  // The next version is another matter.
  await f.install(3);
  await waitFor(async () => expect(await f.placement()).toMatchObject({ version: 3 }));
  expect(f.macs.opened.map(({ launch }) => launch)).toMatchObject(
    [1, 1, 1, 1, 1, 3].map((build) => appLaunch(build)),
  );
  expect(f.macs.prepared).toHaveLength(5);
});

it("takes a Mac that went away in the middle of an update for no refusal", async (test) => {
  const f = await fixture(test);
  await f.install(1);
  const stream = f.macs.connect(f.home.runnerId);
  const asked = Promise.withResolvers<void>();
  const gone = Promise.withResolvers<undefined>();
  f.macs.refuses = () => {
    asked.resolve();
    return gone.promise;
  };
  await f.install(2);
  await asked.promise;
  f.macs.disconnect(f.home.runnerId);
  await f.part.onRunnerDisconnected(f.home.runnerId, stream);
  gone.resolve(undefined);
  f.macs.refuses = undefined;
  f.macs.connect(f.home.runnerId);
  await f.part.reconcile(f.home.runnerId);
  await waitFor(async () => expect(await f.placement()).toMatchObject({ version: 2 }));
  expect(await f.refusal()).toBeNull();
});

it("has a call that arrives as the new version opens wait for it", async (test) => {
  const f = await fixture(test);
  await f.install(1);
  f.macs.connect(f.home.runnerId);
  await f.call("list_events");
  const opening = Promise.withResolvers<void>();
  const open = Promise.withResolvers<undefined>();
  f.macs.refuses = ({ step }) => {
    if (step === "prepare") return undefined;
    opening.resolve();
    return open.promise;
  };
  await f.install(2);
  await opening.promise;
  const read = f.call("list_events");
  const write = f.call("create_event");
  open.resolve(undefined);
  expect(await read).toMatchObject(text("list_events").result);
  // The change was not sent yet either, and it is the same one there: it is made once.
  expect(await write).toMatchObject(text("create_event").result);
  expect(f.macs.calls.map(({ name }) => name).sort()).toEqual([
    "create_event",
    "list_events",
    "list_events",
  ]);
  expect(f.macs.opened).toMatchObject([{ launch: appLaunch(1) }, { launch: appLaunch(2) }]);
});

it("sends no call to a new version whose tool is another one", async (test) => {
  const f = await fixture(test);
  await f.install(1);
  f.macs.connect(f.home.runnerId);
  await f.call("list_events");
  const opening = Promise.withResolvers<void>();
  const open = Promise.withResolvers<undefined>();
  f.macs.refuses = ({ step }) => {
    if (step === "prepare") return undefined;
    opening.resolve();
    return open.promise;
  };
  const [lists, creates] = tools;
  const next = [{ ...creates!, inputSchema: { type: "object", required: ["calendar"] } }];
  const { commit } = await f.publish(2, undefined, next);
  f.macs.tools = next;
  await commit();
  await opening.promise;
  const calls = [f.call(lists!.name), f.call(creates!.name)];
  const refused = Promise.all(
    calls.map((call) => expect(call).rejects.toThrow(/this tool was removed or changed/)),
  );
  open.resolve(undefined);
  await refused;
  expect(f.macs.calls).toHaveLength(1);
});

it("opens one session for the calls that arrive together, its attempt written first, and shares it", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  const open = f.macs.computer.openMcpSession.bind(f.macs.computer);
  const written: unknown[] = [];
  f.macs.computer.openMcpSession = async (input) => {
    written.push(...(await f.attempts()));
    return open(input);
  };
  const answers = await Promise.all([
    f.call("list_events", { arguments: { from: "today" } }),
    f.call("create_event"),
    f.call("create_event"),
  ]);
  expect(answers.map(({ content }) => content)).toEqual([
    [{ type: "text", text: "list_events" }],
    [{ type: "text", text: "create_event" }],
    [{ type: "text", text: "create_event" }],
  ]);
  expect(f.macs.opened).toMatchObject([{ launch: appLaunch(1) }]);
  // The session is the Home's: no agent's end can take it from the others.
  expect(written).toMatchObject([
    { id: f.macs.opened[0]!.id, connectionId: null, terminalEvidenceAt: null },
  ]);
  // They were sent together, so any of them may arrive first.
  const reads = f.macs.calls.filter(({ name }) => name === "list_events");
  expect(reads.map(({ params }) => params)).toMatchObject([
    {
      arguments: { from: "today" },
      _meta: { "opensteer/timeout": 60_000, "opensteer/read": true },
    },
  ]);
  expect(reads[0]!.params._meta).not.toHaveProperty("opensteer/deadline");
  const writes = f.macs.calls.filter(({ name }) => name === "create_event");
  expect(writes).toHaveLength(2);
  for (const { params } of writes) expect(params._meta).not.toHaveProperty("opensteer/read");
});

it("closes an idle app and leaves the plugin on, so the next call opens it again", async (test) => {
  const f = await fixture(test, { appIdleMs: 20 });
  await f.install();
  f.macs.connect(f.home.runnerId);
  await f.call("list_events");
  await waitFor(async () =>
    expect(await f.attempts()).toMatchObject([{ terminalEvidenceAt: expect.any(Date) }]),
  );
  expect(f.macs.openSessions).toBe(0);
  expect(await f.placement()).toMatchObject({ desiredState: "running", lastError: null });
  await f.call("list_events");
  expect(f.macs.opened).toHaveLength(2);
});

it("says nothing is wrong when the app left with nothing under way", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  await f.call("list_events");
  // The Mac started it anew to give it a permission.
  f.macs.quit();
  await waitFor(async () =>
    expect(await f.attempts()).toMatchObject([{ terminalEvidenceAt: expect.any(Date) }]),
  );
  expect(await f.placement()).toMatchObject({ desiredState: "running", lastError: null });
  await f.call("list_events");
  expect(f.macs.opened).toHaveLength(2);
});

it("opens again after the app quits by itself", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  await f.call("list_events");
  f.macs.quit(new ComputerMcpSessionError("failed", "Opensteer Calendar quit."));
  await waitFor(async () =>
    expect(await f.placement()).toMatchObject({ lastError: "Opensteer Calendar quit." }),
  );
  await f.call("list_events");
  expect(f.macs.opened).toHaveLength(2);
  expect(await f.placement()).toMatchObject({ lastError: null });
});

it("opens again for a call the app's session ended under before anything was sent", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  await f.call("list_events");
  // The Mac restarts an app that was given a permission, just as this change is admitted.
  const admitting = Promise.withResolvers<void>();
  const restarted = Promise.withResolvers<void>();
  const authorize = () => {
    admitting.resolve();
    return restarted.promise;
  };
  const call = f.call("create_event", { authorize });
  await admitting.promise;
  f.macs.quit();
  restarted.resolve();
  expect(await call).toMatchObject(text("create_event").result);
  expect(f.macs.opened).toHaveLength(2);
  expect(f.macs.calls.map(({ name }) => name)).toEqual(["list_events", "create_event"]);
});

it("sends a call again to an app that was restarting, once", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  const busy = refusal("busy", "This plugin is restarting. Try again in a moment.");
  for (const [index, name] of ["list_events", "create_event"].entries()) {
    let restarting = true;
    f.macs.respond = (call) => {
      if (!restarting) return text(call.name);
      restarting = false;
      return busy;
    };
    expect(await f.call(name)).toMatchObject(text(name).result);
    // Its session ended with it, and the call went to the app that started after.
    expect(f.macs.opened).toHaveLength(index + 2);
  }
  expect(f.macs.calls).toHaveLength(4);
  f.macs.respond = () => busy;
  expect(await f.call("create_event")).toMatchObject(busy.result);
  expect(f.macs.calls).toHaveLength(6);
});

it("sends a read an update cut off to the new version, and says a change may have been made", async (test) => {
  const f = await fixture(test);
  await f.install(1);
  f.macs.connect(f.home.runnerId);
  f.macs.respond = undefined;
  const update = async (build: number, name: string, documentTools = tools) => {
    // The update before is in: a call goes through one of them, not two.
    await waitFor(async () =>
      expect(await f.placement()).toMatchObject({ version: build - 1, staged: null }),
    );
    const sent = f.macs.calls.length;
    const cut = f.call(name);
    void cut.catch(() => undefined);
    await waitFor(() => expect(f.macs.calls).toHaveLength(sent + 1));
    const { commit } = await f.publish(build, undefined, documentTools);
    f.macs.tools = documentTools;
    await commit();
    return { cut, sent: () => f.macs.calls.length - sent };
  };
  const read = await update(2, "list_events");
  await waitFor(() => expect(read.sent()).toBe(2));
  f.macs.calls.at(-1)!.answer(text("events"));
  expect(await read.cut).toMatchObject(text("events").result);
  expect(f.macs.opened.at(-1)).toMatchObject({ launch: appLaunch(2) });

  const write = await update(3, "create_event");
  await expect(write.cut).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  expect(write.sent()).toBe(1);

  // What read before is a change in the new version: it was never asked about as one.
  const changed = tools.map((tool) => ({ ...tool, annotations: { readOnlyHint: false } }));
  const other = await update(4, "list_events", changed);
  await expect(other.cut).rejects.toThrow(/was updated before the call ran/);
  expect(other.sent()).toBe(1);
});

it("is off in macOS until its app has said otherwise on that Mac, and asks it there by itself", async (test) => {
  const look = vi.fn<(runnerId: RunnerId) => void>();
  const f = await fixture(test, { look });
  const { commit, pluginId } = await f.publish(1, undefined, undefined, ["calendars"]);
  await commit();
  const { runnerId } = f.home;
  const shown = async () => {
    const [installation] = (await f.page()).summary.server!.installations;
    return [installation!.state, installation!.permissions[0]!.state];
  };
  const say = (calendars: DevicePermissionState) =>
    f.database
      .updateTable("devices")
      .set({
        facts: sql`facts || ${JSON.stringify({ plugins: { [appLaunch().bundleId]: { calendars } } })}::jsonb`,
      })
      .where("id", "=", f.deviceId)
      .execute();
  // Away, nobody knows; there, nothing was ever allowed.
  expect(await shown()).toEqual(["offline", "unknown"]);
  f.macs.connect(runnerId);
  expect(await shown()).toEqual(["running", "requestable"]);

  // No agent called: the app was put there and opened once, and the Mac is asked what it says.
  await f.part.reconcile(runnerId);
  await waitFor(() => expect(look).toHaveBeenCalledExactlyOnceWith(runnerId));
  expect(f.macs.opened).toMatchObject([{ runnerId, launch: appLaunch() }]);
  expect(f.macs.calls).toEqual([]);
  for (const state of ["requestable", "denied", "granted"] as const) {
    await say(state);
    expect(await shown()).toEqual(["running", state]);
  }

  // Once it has said, a connection starts nothing.
  f.macs.quit();
  await waitFor(async () =>
    expect((await f.attempts()).at(-1)).toMatchObject({ terminalEvidenceAt: expect.any(Date) }),
  );
  await f.part.reconcile(runnerId);
  await f.part.converge(f.owner, pluginId, 1);
  expect(look).toHaveBeenCalledTimes(1);
  expect(f.macs.opened).toHaveLength(1);

  // A new version may need more, and is asked as it takes over.
  await (await f.publish(2, undefined, undefined, ["calendars", "contacts"])).commit();
  await waitFor(() => expect(look).toHaveBeenCalledTimes(2));
  expect((await f.page()).summary.server!.installations[0]!.permissions).toEqual([
    { permission: "calendars", state: "granted" },
    { permission: "contacts", state: "requestable" },
  ]);

  // Taken off the Mac, what macOS allowed is gone with it: nothing old is believed again.
  const command = { pluginId, deviceId: f.deviceId, idempotencyKey: "again" };
  await f.part.uninstall({
    owner: f.owner,
    pluginId,
    deviceId: f.deviceId,
    command: { type: "plugins.server.uninstall", ...command },
  });
  await f.part.onDataRemoved(runnerId, appLaunch().bundleId);
  await f.part.install({
    owner: f.owner,
    pluginId,
    deviceId: f.deviceId,
    command: { type: "plugins.server.install", ...command },
  });
  expect(await shown()).toEqual(["running", "requestable"]);
  await waitFor(() => expect(look).toHaveBeenCalledTimes(3));
});

it("says why an app that was just put on a Mac does not open, without a call", async (test) => {
  const look = vi.fn();
  const f = await fixture(test, { look });
  await (await f.publish(1, undefined, undefined, ["calendars"])).commit();
  f.macs.connect(f.home.runnerId);
  f.macs.refuses = () => "Opensteer Calendar could not be downloaded on this Mac.";
  await f.part.reconcile(f.home.runnerId);
  await waitFor(async () =>
    expect((await f.page()).summary.server!.installations).toMatchObject([
      {
        state: "failed",
        lastError: "Opensteer Calendar could not be downloaded on this Mac.",
        permissions: [{ permission: "calendars", state: "requestable" }],
      },
    ]),
  );
  expect(look).not.toHaveBeenCalled();
  // It is tried again when the Mac connects.
  f.macs.refuses = undefined;
  await waitFor(async () => {
    await f.part.reconcile(f.home.runnerId);
    expect(look).toHaveBeenCalled();
  });
  expect(await f.placement()).toMatchObject({ lastError: null });
});

it("asks nothing of a Mac while a restored Home waits for its owner, and catches up by itself after that", async (test) => {
  const look = vi.fn<(runnerId: RunnerId) => void>();
  let restorePending = false;
  const f = await fixture(test, { look, restorePending: () => restorePending });
  // The backup has a version one Mac never took, and an app another was not seen to remove.
  const { commit, pluginId } = await f.publish(1, undefined, undefined, ["calendars"]);
  await commit();
  const other = await f.otherMac();
  const command = { pluginId, deviceId: other.deviceId };
  await f.part.install({
    owner: f.owner,
    ...command,
    command: { type: "plugins.server.install", ...command, idempotencyKey: "there" },
  });
  await f.part.uninstall({
    owner: f.owner,
    ...command,
    command: { type: "plugins.server.uninstall", ...command, idempotencyKey: "gone" },
  });
  await (await f.publish(2, undefined, undefined, ["calendars"])).commit();
  const before = await f.placement();
  expect(before).toMatchObject({ version: 1, activeVersion: 2 });
  f.macs.removals.length = 0;

  restorePending = true;
  f.macs.connect(f.home.runnerId);
  f.macs.connect(other.runnerId);
  await f.part.recover();
  for (const { runnerId } of [f.home, other]) {
    await f.part.reconcile(runnerId);
    await f.part.deliverDataRemovals(runnerId);
  }
  await f.part.converge(f.owner, pluginId, 2);
  await expect(f.call("list_events")).rejects.toThrow(
    "Resume this restored Home to start plugins.",
  );
  for (const asked of [f.macs.prepared, f.macs.opened, f.macs.closed, f.macs.removals])
    expect(asked).toEqual([]);
  expect(look).not.toHaveBeenCalled();
  expect(await f.attempts()).toEqual([]);
  // Waiting is no failure of the plugin's.
  expect(await f.placement()).toEqual(before);
  expect(await f.refusal()).toBeNull();

  restorePending = false;
  await f.part.resume();
  await waitFor(async () => expect(await f.placement()).toMatchObject({ version: 2 }));
  await waitFor(() => expect(look).toHaveBeenCalledWith(f.home.runnerId));
  expect(f.macs.prepared).toMatchObject([{ launch: appLaunch(2) }]);
  expect(f.macs.opened).toMatchObject([{ runnerId: f.home.runnerId, launch: appLaunch(2) }]);
  expect(f.macs.removals).toContainEqual({
    runnerId: other.runnerId,
    dataKey: appLaunch().bundleId,
  });
  expect(await f.call("list_events")).toMatchObject(text("list_events").result);
});

it("looks after one plugin on its Macs without waking the others there", async (test) => {
  const f = await fixture(test);
  const pluginId = await f.install();
  const beside = await stageMacPlugin(f.database, f.part, {
    owner: f.owner,
    deviceId: f.deviceId,
    name: "Reminders",
    bundleId: "com.opensteer.plugin.apple-reminders",
  });
  await beside.commit();
  f.macs.connect(f.home.runnerId);
  await f.part.converge(f.owner, pluginId, 1);
  await waitFor(() => expect(f.macs.opened).toHaveLength(1));
  // Closing waits for whatever else it had begun.
  await f.part.close();
  expect(f.macs.opened).toMatchObject([{ launch: appLaunch(1) }]);
});

it("opens no app on a Mac that is off for agents", async (test) => {
  const look = vi.fn();
  const f = await fixture(test, { look });
  await f.install();
  await f.setPolicy({ use: false });
  f.macs.connect(f.home.runnerId);
  await f.part.reconcile(f.home.runnerId);
  // Closing waits for whatever it was doing.
  await f.part.close();
  expect(f.macs.opened).toEqual([]);
  expect(look).not.toHaveBeenCalled();
  expect(await f.placement()).toMatchObject({ lastError: null });
});

it("ends a session at rest and never one a call is using", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  f.macs.respond = undefined;
  const calling = f.call("list_events");
  await waitFor(() => expect(f.macs.calls).toHaveLength(1));
  const server = (await f.part.generation(f.owner, (await f.placement()).installationId))!;
  await f.part.mcp.rest(server);
  expect(f.macs.openSessions).toBe(1);
  f.macs.calls[0]!.answer(text("done"));
  expect(await calling).toMatchObject(text("done").result);
  await f.part.mcp.rest(server);
  expect(f.macs.openSessions).toBe(0);
  expect((await f.attempts()).at(-1)?.terminalEvidenceAt).toBeInstanceOf(Date);
});

it("opens again at once when its app went away during a read, and calls a write unknown", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  f.macs.respond = undefined;
  const gone = () => new ComputerMcpSessionError("failed", "The plugin's app stopped.");
  const read = f.call("list_events");
  await waitFor(() => expect(f.macs.calls).toHaveLength(1));
  f.macs.quit(gone());
  await waitFor(() => expect(f.macs.calls).toHaveLength(2));
  f.macs.calls[1]!.answer(text("events"));
  expect(await read).toMatchObject(text("events").result);
  expect(await f.placement()).toMatchObject({ lastError: null });

  const write = f.call("create_event");
  await waitFor(() => expect(f.macs.calls).toHaveLength(3));
  f.macs.quit(gone());
  await expect(write).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  expect(f.macs.calls).toHaveLength(3);
});

it("needs the device on for agents and not Run tasks", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  f.macs.runTasks = false;
  await f.setPolicy({ agents: false, commands: false });
  await expect(f.call("list_events")).resolves.toMatchObject({
    content: [{ text: "list_events" }],
  });
  await f.setPolicy({ use: false });
  await expect(f.call("list_events")).rejects.toMatchObject({ reason: "device-access-off" });
  expect(f.macs.calls).toHaveLength(1);
});

it("has no Start or Stop", async (test) => {
  const f = await fixture(test);
  const pluginId = await f.install();
  const input = { owner: f.owner, pluginId };
  for (const [method, type] of [
    ["start", "plugins.server.start"],
    ["stop", "plugins.server.stop"],
  ] as const)
    await expect(
      f.part[method]({
        ...input,
        command: { type, pluginId, deviceId: f.deviceId, idempotencyKey: type },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
  expect(await f.placement()).toMatchObject({ desiredState: "running" });
});

it("says an app whose tools are not the document's needs repair, and tries again next time", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  f.macs.tools = [{ ...tools[0]!, annotations: { readOnlyHint: false } }, tools[1]!];
  await expect(f.call("create_event")).rejects.toThrow(/install it again to repair it/);
  expect(f.macs.calls).toEqual([]);
  expect(await f.attempts()).toMatchObject([{ terminalEvidenceAt: expect.any(Date) }]);
  expect(await f.placement()).toMatchObject({ lastError: expect.stringContaining("repair") });
  f.macs.tools = tools;
  await f.call("create_event");
  expect(await f.placement()).toMatchObject({ lastError: null });
});

it("goes back to an earlier version one Mac at a time too, once each has it", async (test) => {
  const f = await fixture(test);
  const pluginId = await f.install(1);
  f.macs.connect(f.home.runnerId);
  // Publishing alone leaves the version that answers as it is.
  const { commit } = await f.publish(2);
  await f.call("list_events");
  await commit();
  await waitFor(async () => expect(await f.placement()).toMatchObject({ version: 2 }));
  expect(f.macs.closed).toContain(f.macs.opened[0]!.id);

  const activate = (version: number, expectedVersion: number) =>
    commitPersonalMutation(f.database, (tx) =>
      f.plugins.activateVersion(tx, {
        ownerId: f.owner,
        pluginId,
        version,
        expectedVersion,
        binding: { originConnectionId: null, subject: { kind: "person" }, widening: "none" },
      }),
    );
  await activate(1, 2);
  expect(await f.placement()).toMatchObject({ version: 2, activeVersion: 1 });
  // An earlier version can be refused as a later one can.
  f.macs.refuses = ({ build }) => (build === 1 ? "It is no longer in the catalog." : undefined);
  await f.part.converge(f.owner, pluginId, 1);
  await waitFor(async () =>
    expect(await f.refusal()).toEqual({ version: 1, reason: "It is no longer in the catalog." }),
  );
  expect(await f.placement()).toMatchObject({ version: 2, lastError: null });
  f.macs.refuses = undefined;
  expect((await f.page()).summary).toMatchObject({ version: 2, chosenVersion: 1 });
  // The one that answers, chosen again before the Mac took the other, undoes it.
  await activate(2, 1);
  expect((await f.page()).summary).toMatchObject({ version: 2, chosenVersion: 2 });
  expect(await f.store.tools(f.owner, pluginId)).toHaveLength(2);
  await activate(1, 2);
  await f.call("list_events");
  expect(f.macs.opened.at(-1)).toMatchObject({ launch: appLaunch(2) });
  await f.part.converge(f.owner, pluginId, 1);
  await waitFor(async () =>
    expect(await f.placement()).toMatchObject({
      version: 1,
      descriptor: { launch: { build: 1 } },
    }),
  );
  expect(await f.store.tools(f.owner)).toHaveLength(2);
  await f.call("list_events");
  expect(f.macs.opened.at(-1)).toMatchObject({ launch: appLaunch(1) });
  expect(f.macs.overlapped).toBe(false);
});

it("removes the app from its Mac by its bundle ID, once that Mac is there to be asked", async (test) => {
  const f = await fixture(test);
  const pluginId = await f.install();
  await f.part.uninstall({
    owner: f.owner,
    pluginId,
    deviceId: f.deviceId,
    command: {
      type: "plugins.server.uninstall",
      pluginId,
      deviceId: f.deviceId,
      idempotencyKey: "gone",
    },
  });
  expect(await f.placement()).toMatchObject({ retired: true });
  expect(f.macs.removals.at(-1)).toEqual({
    runnerId: f.home.runnerId,
    dataKey: "com.opensteer.plugin.apple-calendar",
  });
  await f.part.onDataRemoved(f.home.runnerId, "com.opensteer.plugin.apple-calendar");
  expect(await f.store.pendingDataRemovals()).toEqual([]);
});

it("brings back no grant, rule or channel when it is removed from a Mac and installed again", async (test) => {
  const f = await fixture(test);
  const pluginId = await f.install();
  const other = await f.otherMac();
  const place = (deviceId: DeviceId, key: string) => ({
    owner: f.owner,
    pluginId,
    deviceId,
    command: { type: "plugins.server.install" as const, pluginId, deviceId, idempotencyKey: key },
  });
  await f.part.install(place(other.deviceId, "other"));
  const change = (rule: "allow", deviceId: DeviceId) => ({
    kind: "plugin" as const,
    pluginId,
    source: { kind: "device" as const, deviceId },
    rule,
    tools: { kind: "readOnly" as const },
  });
  for (const deviceId of [f.deviceId, other.deviceId]) {
    const command = {
      type: "access.set" as const,
      change: change("allow", deviceId),
      idempotencyKey: `rule-${deviceId}`,
    };
    await setAccessRule(f.database, command, {
      ownerUserId: f.owner,
      identity: {
        type: command.type,
        idempotencyKey: command.idempotencyKey,
        requestedBy: f.owner,
        authoritySource: { kind: "person" },
        request: command,
      },
    });
  }
  const connections = new AgentConnectionStore(f.database);
  const connection = await connections.create({
    userId: f.owner,
    label: "Agent",
    clientName: "Agent",
    accessMode: "full-access",
    resource: "http://localhost/mcp",
    expiresAt: new Date(Date.now() + 60_000),
    grant: {
      scope: "selected",
      tasks: false,
      resources: [f.deviceId, other.deviceId].map((deviceId) => ({
        kind: "plugin" as const,
        target: { kind: "installed" as const, pluginId, deviceId },
        access: "read-write" as const,
      })),
    },
  });
  await connections.connect(connection.id, { accessHash: "messages-agent" });
  const { installationId } = await f.placement();
  const channel = createIntegrationId("connection");
  await sql`insert into channel_connections(id,owner_user_id,provider,connection_method,status,display_name,capabilities,runner_id,transport_kind,plugin_installation_id)
    values(${channel},${f.owner},'imessage','computer','connected','Messages','[]',${f.home.runnerId},'computer',${installationId})`.execute(
    f.database,
  );
  const held = async () => {
    const { grant } = await f.database
      .selectFrom("agentConnections")
      .select("grant")
      .where("id", "=", connection.id)
      .executeTakeFirstOrThrow();
    const [now] = await connectionGrantsAsHeld(f.database, f.owner, [grant]);
    return {
      named: grant.scope === "selected" ? grant.resources.length : null,
      reaches: coveredPluginServers(now!).map((part) => part.installationId ?? part.pluginId),
    };
  };
  const channelStatus = async () =>
    (
      await f.database
        .selectFrom("channelConnections")
        .select("status")
        .where("id", "=", channel)
        .executeTakeFirstOrThrow()
    ).status;
  const elsewhere = (await f.placement(other.runnerId)).installationId;
  expect((await held()).reaches.toSorted()).toEqual([installationId, elsewhere].toSorted());

  await f.part.uninstall({
    owner: f.owner,
    pluginId,
    deviceId: f.deviceId,
    command: {
      type: "plugins.server.uninstall",
      pluginId,
      deviceId: f.deviceId,
      idempotencyKey: "gone",
    },
  });
  expect(await held()).toEqual({ named: 1, reaches: [elsewhere] });
  expect(await channelStatus()).toBe("revoked");

  // Its old copy goes first.
  await expect(f.part.install(place(f.deviceId, "again"))).rejects.toThrow(/still removing/);
  await f.part.onDataRemoved(f.home.runnerId, "com.opensteer.plugin.apple-calendar");
  await f.part.install(place(f.deviceId, "again"));
  // Its own choice is gone with it. It starts again as limited as the copy that stayed.
  expect(await f.placement()).toMatchObject({
    retired: false,
    accessRule: null,
    accessLevel: "read",
    accessTools: null,
  });
  // The other Mac keeps what the person chose for it.
  expect(await f.placement(other.runnerId)).toMatchObject({
    accessRule: "allow",
    accessLevel: "read",
  });
  expect(await held()).toEqual({ named: 1, reaches: [elsewhere] });
  expect(await channelStatus()).toBe("revoked");
});

it("waits for the app's answer to a call it stops, and keeps what the app says", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  f.macs.respond = undefined;
  const stopped = new AbortController();
  const other = new AbortController();
  const first = f.call("create_event", { signal: stopped.signal });
  await waitFor(() => expect(f.macs.calls).toHaveLength(1));
  const next = f.call("create_event", { signal: other.signal });
  stopped.abort();
  await f.macs.calls[0]!.cancelled;
  let settled = false;
  void first.finally(() => (settled = true)).catch(() => {});
  // Nothing is said, and nobody else's call starts, until the app has said what it did.
  expect(await f.attempts()).toMatchObject([{ terminalEvidenceAt: null }]);
  expect(settled).toBe(false);
  expect(f.macs.calls).toHaveLength(1);
  f.macs.calls[0]!.answer(refusal("failed", "Stopped before anything changed."));
  await expect(first).resolves.toMatchObject({
    isError: true,
    structuredContent: { error: { code: "failed" } },
  });
  await waitFor(() => expect(f.macs.calls).toHaveLength(2));
  f.macs.calls[1]!.answer(text("made"));
  await expect(next).resolves.toMatchObject({ content: [{ text: "made" }] });
  expect(f.macs.opened).toHaveLength(1);
});

it("reports a change the app cannot vouch for as unknown", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  f.macs.respond = () => refusal("outcome-unknown", "It may have been made.");
  await expect(f.call("create_event")).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  f.macs.respond = undefined;
  const lost = f.call("create_event");
  await waitFor(() => expect(f.macs.calls).toHaveLength(2));
  f.macs.disconnect(f.home.runnerId);
  await expect(lost).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  // Nothing was sent twice.
  expect(f.macs.calls).toHaveLength(2);
  await waitFor(async () =>
    expect(await f.attempts()).toMatchObject([
      { terminalEvidenceAt: null, contactLostAt: expect.any(Date) },
    ]),
  );
});

it("opens no second session while the Mac has not confirmed the first one ended", async (test) => {
  const f = await fixture(test);
  await f.install();
  const stream = f.macs.connect(f.home.runnerId);
  await f.call("create_event");
  f.macs.disconnect(f.home.runnerId);
  await f.part.onRunnerDisconnected(f.home.runnerId, stream);
  f.macs.connect(f.home.runnerId);
  f.macs.confirms = false;
  await expect(f.call("create_event")).rejects.toThrow(/finishing an earlier call/);
  f.macs.confirms = true;
  await f.part.reconcile(f.home.runnerId);
  await f.call("create_event");
  expect(f.macs.opened).toHaveLength(2);
  expect((await f.attempts())[0]).toMatchObject({ terminalEvidenceAt: expect.any(Date) });
});

it("does not hold one caller's refusal or stop against another who waits for the same session", async (test) => {
  const f = await fixture(test);
  await f.install();
  f.macs.connect(f.home.runnerId);
  const refused = f.call("create_event", {
    authorize: async () => {
      throw new Error("not this agent");
    },
  });
  const allowed = f.call("create_event");
  await expect(refused).rejects.toThrow("not this agent");
  await expect(allowed).resolves.toMatchObject({ content: [{ text: "create_event" }] });
  expect(f.macs.calls).toHaveLength(1);
});

const row = (
  accessRule: string | null,
  accessLevel: string | null = null,
  accessTools: string[] | null = null,
) => ({ accessRule, accessLevel, accessTools });

/** Macs at Full access, so that only a choice about the plugin decides, with the plugin on one. */
async function addedMacs(test: TestContext) {
  const f = await fixture(test);
  const preset = (rule: "allow" | "ask") => ({
    rules: { preset: rule, kept: { browser: true, runTasks: true, forwarding: false } },
  });
  await f.setPolicy({ use: true, ...preset("allow") });
  const pluginId = await f.install();
  let count = 0;
  const add = async (deviceId: DeviceId) => {
    await f.part.install({
      owner: f.owner,
      pluginId,
      deviceId,
      command: {
        type: "plugins.server.install",
        pluginId,
        deviceId,
        idempotencyKey: `add-${count++}`,
      },
    });
  };
  const target = (deviceId: DeviceId) =>
    ({ kind: "plugin", pluginId, source: { kind: "device", deviceId } }) as const;
  const save = (deviceId: DeviceId, saved: Saved) =>
    f.saveRule({ kind: "device", deviceId }, saved);
  const rule = async (deviceId: DeviceId) =>
    (await accessSubject(f.database, f.owner, target(deviceId)))!.rule;
  return { ...f, pluginId, preset, add, save, rule };
}

it.for<[string, Saved | null, ReturnType<typeof row>]>([
  ["Don't allow", { rule: "refuse" }, row("refuse")],
  ["Ask first", { rule: "ask" }, row("ask")],
  ["read-only tools", { tools: { kind: "readOnly" } }, row(null, "read")],
  ["named tools", { tools: only("list_events") }, row(null, "read-write", ["list_events"])],
  [
    "Ask first with named tools",
    { rule: "ask", tools: only("create_event") },
    row("ask", "read-write", ["create_event"]),
  ],
  // An Allow limits nothing: a further Mac follows its own setting.
  ["Allow", { rule: "allow" }, row(null)],
  ["no choice", null, row(null)],
])(
  "adds a plugin to a second Mac as limited as on the first: %s",
  async ([, saved, expected], test) => {
    const f = await addedMacs(test);
    if (saved) await f.save(f.deviceId, saved);
    const first = await f.placement();
    const other = await f.otherMac();
    await f.add(other.deviceId);
    expect(await f.placement(other.runnerId)).toMatchObject({ retired: false, ...expected });
    expect(accessRuleWidens(await f.rule(f.deviceId), await f.rule(other.deviceId))).toBe(false);
    // The first Mac keeps what was saved, and a choice made for one stays that one's.
    expect(await f.placement()).toMatchObject({
      accessRule: first.accessRule,
      accessLevel: first.accessLevel,
      accessTools: first.accessTools,
    });
    await f.save(other.deviceId, { rule: "allow", tools: { kind: "all" } });
    expect((await f.placement()).accessRule).toBe(first.accessRule);
  },
);

it("still asks on a second Mac set to Ask first when the first was allowed", async (test) => {
  const f = await addedMacs(test);
  await f.save(f.deviceId, { rule: "allow" });
  const other = await f.otherMac();
  await f.setPolicy(f.preset("ask"), other.deviceId);
  await f.add(other.deviceId);
  expect(await f.rule(other.deviceId)).toMatchObject({ decision: "ask" });
});

it("starts a third Mac with the strictest of two that differ, whichever was first", async (test) => {
  const f = await addedMacs(test);
  const second = await f.otherMac();
  await f.add(second.deviceId);
  const third = await f.otherMac();
  const readOnly = { rule: "allow", tools: { kind: "readOnly" } } as const;
  const named = { rule: "ask", tools: only("create_event", "list_events") } as const;
  for (const [one, two] of [
    [readOnly, named],
    [named, readOnly],
  ]) {
    await f.save(f.deviceId, one!);
    await f.save(second.deviceId, two!);
    await f.add(third.deviceId);
    // Of the named tools, the one that only reads.
    expect(await f.placement(third.runnerId)).toMatchObject(
      row("ask", "read-write", ["list_events"]),
    );
    await f.part.uninstall({
      owner: f.owner,
      pluginId: f.pluginId,
      deviceId: third.deviceId,
      command: {
        type: "plugins.server.uninstall",
        pluginId: f.pluginId,
        deviceId: third.deviceId,
        idempotencyKey: `take-off-${one!.rule}`,
      },
    });
    await f.part.onDataRemoved(third.runnerId, "com.opensteer.plugin.apple-calendar");
  }
  await f.save(second.deviceId, { rule: "refuse" });
  await f.add(third.deviceId);
  expect(await f.rule(third.deviceId)).toMatchObject({ decision: "refuse" });
});

it("starts fresh once the plugin was taken off every Mac", async (test) => {
  const f = await addedMacs(test);
  await f.save(f.deviceId, { rule: "refuse", tools: { kind: "readOnly" } });
  await f.part.uninstall({
    owner: f.owner,
    pluginId: f.pluginId,
    deviceId: f.deviceId,
    command: {
      type: "plugins.server.uninstall",
      pluginId: f.pluginId,
      deviceId: f.deviceId,
      idempotencyKey: "take-off",
    },
  });
  await f.part.onDataRemoved(f.home.runnerId, "com.opensteer.plugin.apple-calendar");
  const other = await f.otherMac();
  for (const { deviceId, runnerId } of [other, { ...f, runnerId: f.home.runnerId }]) {
    await f.add(deviceId);
    expect(await f.placement(runnerId)).toMatchObject({ retired: false, ...row(null) });
  }
});

it("remembers the choice through a version that has no app, and gives it to the next Mac", async (test) => {
  const f = await addedMacs(test);
  await f.save(f.deviceId, { rule: "refuse" });
  const key = { callerKey: "agent", publishKey: "page-only", name: "Calendar" };
  const reserved = await f.plugins.reserve({
    ...key,
    ownerId: f.owner,
    pluginId: f.pluginId,
    source: { origin: "agent" },
  });
  if (reserved.kind !== "reserved") throw new Error("Expected a new version");
  await commitPersonalMutation(f.database, (tx) =>
    f.plugins.commitVersion(tx, {
      ...key,
      ownerId: f.owner,
      pluginId: f.pluginId,
      nextVersion: reserved.nextVersion,
      pages: { sha256: "a".repeat(64), sizeBytes: 1 },
      pageSource: "pages",
    }),
  );
  expect(await f.placement()).toMatchObject({ retired: true, accessRule: "refuse" });
  const other = await f.otherMac();
  await (await f.publish(3, other.deviceId)).commit();
  expect(await f.placement(other.runnerId)).toMatchObject({ retired: false, ...row("refuse") });
});
