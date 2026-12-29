import { commandRequestView } from "@opensteer/client/host";
import { randomUUID } from "node:crypto";
import {
  AgentGrantSchema,
  createId,
  deviceThingKey,
  type AgentGrant,
  type AuthenticatedSession,
  type UserId,
} from "@opensteer/core";
import {
  accessRuleChange,
  accessSubject,
  AgentConnectionStore,
  CommandRequestStore,
  PluginStore,
  setAccessRule,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { describeStore, type StoreFixture } from "@opensteer/database/test-support/store";
import {
  accessChangeTarget,
  AccessChangeSchema,
  accessTargetKey,
  deviceAccess,
  type AccessChange,
  type AccessTarget,
  type HostApiCommand,
  type HostApiServerContext,
  type PluginSource,
} from "@opensteer/protocol";
import { commandReviewFields } from "@opensteer/protocol/command-review";
import { commandTable, type CommandRow, type CommandType } from "@opensteer/protocol/command-table";
import { sql } from "kysely";
import { expect } from "vitest";
import { AccessAsk } from "../access/access-ask.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import {
  addMac,
  installMacPlugin,
  installOnAnotherMac,
} from "../plugins/parts/mac-app.test-support.js";
import { personActor, type PersonActor } from "./actor.js";
import { runCommandEffect } from "./command-effect.js";
import { CardWords, Sent } from "./card-words.js";
import { changedValues } from "./changed-values.test-support.js";
import {
  agentCommandAdmission,
  agentCommandScope,
  dispatchCommand,
  type AgentCommandDoor,
} from "./dispatch.js";
import { accessChangeWords } from "./grant-words.js";
import type { CommandRegistry } from "./registry.js";
import { CommandRequestService, type ProposerLineageKey } from "./requests.js";

const types = Object.keys(commandTable) as CommandType[];

/**
 * From the security review of these cards, turned around: each test was the proof of a card that
 * hid something, and passes now that it does not. The rule behind them is `CardWords`: a value is
 * left out of the data only where the words say that value.
 */
describeStore("a card hides nothing of what is stored", (it) => {
  async function setup(storeFixture: StoreFixture) {
    const f = await storeFixture.startRunFixture(`sec-b-${randomUUID().slice(0, 8)}`);
    const { database, store } = storeFixture;
    for (const [table, id] of [
      ["threads", f.threadId],
      ["runs", f.run.id],
    ] as const)
      await database
        .updateTable(table)
        .set({ accessMode: "auto" })
        .where("id", "=", id as never)
        .execute();

    const commandStore = new CommandRequestStore(database, store.requests);
    const service = new CommandRequestService({
      store: commandStore,
      database,
      requests: store.requests,
      later: () => {},
    });

    const connections = new AgentConnectionStore(database);
    const plugins = new PluginStore(database);

    const setRule = async (
      change: AccessChange,
      actor?: PersonActor,
      key = randomUUID().toString(),
    ) =>
      (
        await setAccessRule(
          database,
          { type: "access.set", change, idempotencyKey: key },
          {
            ownerUserId: f.userId,
            identity: {
              type: "access.set",
              idempotencyKey: key,
              request: { change },
              requestedBy: f.userId,
              authoritySource: { kind: "person" },
              ...(actor?.proposal?.readmit ? { admit: actor.proposal.readmit } : {}),
            },
            compared: actor?.proposal?.compared,
          },
        )
      ).result;

    const registry = Object.fromEntries(
      types.map((type) => [
        type,
        {
          accepts: "person",
          run: async (_actor: PersonActor, command: HostApiCommand) => ({ type, command }) as never,
        },
      ]),
    ) as unknown as CommandRegistry;

    Object.assign(registry, {
      "access.set": {
        accepts: "person",
        run: (actor: PersonActor, command: Extract<HostApiCommand, { type: "access.set" }>) =>
          setRule(command.change, actor, command.idempotencyKey),
      },
      "connection.update": {
        accepts: "person",
        run: async (
          actor: PersonActor,
          command: Extract<HostApiCommand, { type: "connection.update" }>,
        ) => {
          const connection = await connections.update(f.userId, {
            connectionId: command.connectionId,
            expectedRevision: command.expectedRevision,
            compared: actor.proposal?.compared,
            ...(command.label !== undefined ? { label: command.label } : {}),
            ...(command.accessMode !== undefined ? { accessMode: command.accessMode } : {}),
            ...(command.grant !== undefined ? { grant: command.grant } : {}),
          });
          return { type: "connection.update", connection };
        },
      },
    });

    const sessionId = `ses_${randomUUID()}`;
    const hour = 60 * 60_000;
    await database
      .insertInto("authSessions")
      .values({
        id: sessionId as never,
        userId: f.userId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + hour),
        absoluteExpiresAt: new Date(Date.now() + hour),
        createdAt: new Date(),
        updatedAt: new Date(),
        lastSeenAt: new Date(),
        deviceLabel: "Owner phone",
        ipAddress: null,
        userAgent: null,
      })
      .execute();
    const session = { id: sessionId, user: { id: f.userId } } as unknown as AuthenticatedSession;
    const context = {
      session,
      headers: {},
      requestId: randomUUID(),
    } as HostApiServerContext;

    const run = {
      kind: "run",
      key: `run:${f.run.id}`,
      userId: f.userId as UserId,
      accessMode: "auto",
      thread: { id: f.threadId },
      claims: { runId: f.run.id },
    } as unknown as AgentCaller;

    const proposeDirect = async (command: HostApiCommand, reason?: string) => {
      const result = await service.propose({
        ownerUserId: f.userId,
        command,
        ask: { status: "ask", reason: "approval" },
        face: undefined,
        proposer: {
          kind: "run",
          name: "Claude Code",
          taskTitle: "Tidy up",
          key: `task:${f.threadId}` as ProposerLineageKey,
        },
        origin: { runId: f.run.id, threadId: f.threadId },
        callKey: randomUUID(),
        ...(reason ? { reason } : {}),
      });
      if (result.status !== "pending") throw new Error(`Expected pending, got ${result.status}`);
      const request = (await store.requests.get(result.requestId))!;
      return {
        requestId: result.requestId,
        request,
        view: commandRequestView(request)!,
      };
    };

    const withdraw = (requestId: string) =>
      service.withdraw({
        ownerUserId: f.userId,
        requestId: requestId as never,
        proposerKey: `task:${f.threadId}` as ProposerLineageKey,
      });

    const approve = async (
      requestId: string,
      expectedRevision?: string,
      first: () => Promise<unknown> = async () => undefined,
    ) => {
      const rev = expectedRevision ?? (await store.requests.revision(requestId as never))!;
      return service.approve(
        personActor(context),
        {
          requestId: requestId as never,
          expectedRevision: rev,
          idempotencyKey: randomUUID(),
        },
        async (person, approved) => {
          await first();
          return dispatchCommand(person, approved, { registry }, context);
        },
        (proposal) => personActor(context, proposal),
      );
    };

    const runner = await database
      .selectFrom("executionEnvironments")
      .select("runnerId")
      .where("id", "=", f.environmentId)
      .executeTakeFirstOrThrow();
    const homeDeviceId = await store.requireSelfDeviceId(runner.runnerId!);
    await database
      .updateTable("devices")
      .set({ kind: "home", platform: "macos", name: "Home Mac" })
      .where("id", "=", homeDeviceId)
      .execute();

    const createConnection = async (label: string, grant: AgentGrant) => {
      const created = await connections.create({
        userId: f.userId,
        label,
        clientName: label,
        accessMode: "auto",
        resource: "https://home.test/mcp",
        expiresAt: new Date(Date.now() + hour),
        grant,
      });
      await connections.connect(created.id, { accessHash: randomUUID() });
      return created;
    };

    const door: AgentCommandDoor = {
      registry,
      admit: agentCommandAdmission(database),
      scope: agentCommandScope(database),
      secretDigestKey: Buffer.alloc(32, 0x33),
      propose: (_agent, command, ask, face) =>
        service.propose({
          ownerUserId: f.userId,
          command,
          ask,
          face,
          proposer: {
            kind: "run",
            name: "Claude Code",
            taskTitle: "Tidy up",
            key: `task:${f.threadId}` as ProposerLineageKey,
          },
          origin: { runId: f.run.id, threadId: f.threadId },
          callKey: (command as { idempotencyKey: string }).idempotencyKey,
        }),
    };

    /** A change of one connected agent's grant, as its card shows it. */
    const askGrant = (connectionId: string, grant: AgentGrant, expectedRevision = 1) =>
      proposeDirect({
        type: "connection.update",
        idempotencyKey: randomUUID(),
        connectionId: connectionId as never,
        expectedRevision,
        grant,
      });

    return {
      askGrant,
      f,
      database,
      store,
      service,
      connections,
      plugins,
      setRule,
      run,
      door,
      homeDeviceId,
      proposeDirect,
      withdraw,
      approve,
      createConnection,
    };
  }

  type View = NonNullable<ReturnType<typeof commandRequestView>>;
  /** All a person can read on a card of what would be stored. */
  const card = ({ gives, lines, rows, sentence }: View) =>
    JSON.stringify([sentence, gives, lines, rows]);
  const values = ({ rows }: View) => rows.flatMap(({ value }) => (value === null ? [] : [value]));
  const nothing: AgentGrant = { scope: "selected", tasks: false, resources: [] };
  const selected = (resources: readonly object[], fields: object = {}) =>
    AgentGrantSchema.parse({ ...nothing, resources, ...fields });

  it("refuses main computer files alone before asking the person", async ({ storeFixture }) => {
    const { askGrant, createConnection, database, homeDeviceId } = await setup(storeFixture);
    const conn = await createConnection("Helper", nothing);
    await expect(askGrant(conn.id, selected([], { files: [homeDeviceId] }))).rejects.toMatchObject({
      code: "bad_request",
      message: "Ask for Tasks to use files and commands on the main computer.",
    });
    expect(
      await database.selectFrom("requests").select("id").where("status", "=", "pending").execute(),
    ).toEqual([]);
  });

  it("shows main computer files only with Tasks and saves exactly what was shown", async ({
    storeFixture,
  }) => {
    const { askGrant, approve, connections, createConnection, database, homeDeviceId, f } =
      await setup(storeFixture);
    const { deviceId } = await addMac(database, f.runnerId, "Studio Mac");
    for (const tasks of [true, false]) {
      const conn = await createConnection(tasks ? "Task helper" : "File helper", nothing);
      const { request, requestId, view } = await askGrant(
        conn.id,
        selected([], { tasks, files: [homeDeviceId, deviceId] }),
      );
      const expected = selected([], { tasks, files: [deviceId] });
      expect(request.command?.command.grant).toEqual(expected);
      expect(card(view)).not.toContain(homeDeviceId);
      expect(card(view)).not.toContain("Home Mac");
      expect(card(view)).toMatch(/files and commands on “Studio Mac”/iu);
      expect(
        card(view).match(/tasks, including files and commands on the main computer/giu) ?? [],
      ).toHaveLength(tasks ? 1 : 0);
      expect(view.rows).toEqual([]);
      expect(await approve(requestId)).toMatchObject({ status: "done" });
      const [saved] = await connections.list(f.userId, { ids: [conn.id] });
      expect(saved?.grant).toEqual(expected);
    }
  });

  it("rechecks a waiting main computer file request before acting", async ({ storeFixture }) => {
    const { askGrant, approve, connections, createConnection, database, homeDeviceId, f, store } =
      await setup(storeFixture);
    for (const tasks of [true, false]) {
      const conn = await createConnection(tasks ? "Task helper" : "File helper", nothing);
      // An older card still has the legacy file entry when the Home becomes known.
      const markGone = (removedAt: Date | null) =>
        database.updateTable("devices").set({ removedAt }).where("id", "=", homeDeviceId).execute();
      await markGone(new Date());
      const { requestId } = await askGrant(conn.id, selected([], { tasks, files: [homeDeviceId] }));
      await markGone(null);
      if (tasks) {
        await expect(approve(requestId)).rejects.toMatchObject({ reason: "request-changed" });
        const refreshed = await store.requests.get(requestId);
        expect(refreshed?.command?.command.grant).toEqual(selected([], { tasks }));
        expect(await approve(requestId)).toMatchObject({ status: "done" });
      } else {
        const failed = {
          status: "failed",
          message: "Ask for Tasks to use files and commands on the main computer.",
        };
        expect(await approve(requestId)).toMatchObject(failed);
        const closed = await store.requests.get(requestId);
        expect(closed?.status).not.toBe("pending");
        expect(closed?.command?.outcome).toMatchObject(failed);
      }
      const [saved] = await connections.list(f.userId, { ids: [conn.id] });
      expect(saved?.grant).toEqual(selected([], { tasks }));
    }
  });

  it("reads differently for any single changed value, and an Allow stores what it said", async ({
    storeFixture,
  }) => {
    const {
      approve,
      askGrant,
      connections,
      createConnection,
      database,
      f,
      homeDeviceId,
      withdraw,
    } = await setup(storeFixture);
    const { pluginId } = await installMacPlugin(database, {
      owner: f.userId,
      deviceId: homeDeviceId,
      name: "Mailboxes",
    });
    const { deviceId: macId } = await addMac(database, f.runnerId, "Studio Mac");
    const profileId = createId("browserProfile");
    await database
      .insertInto("browserProfiles")
      .values({
        id: profileId,
        ownerId: f.userId,
        name: "Work",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .execute();
    const target = { kind: "installed", pluginId };
    const write = { access: "read-write" };
    const pool = [
      (await addMac(database, f.runnerId, "Other Mac")).deviceId,
      macId,
      createId("device"),
      profileId,
      pluginId,
      ..."read read-write device-apps guest-browser writeAny Gma\u0456l".split(" "),
      true,
    ];
    const grants = [
      selected([], { tasks: true, files: [macId] }),
      selected([{ kind: "device", deviceId: homeDeviceId }], { files: [macId] }),
      selected([{ kind: "browser-profile", profileId }]),
      selected([{ kind: "plugin", target, ...write }]),
      selected([
        {
          kind: "plugin",
          target: { ...target, deviceId: macId },
          ...write,
          tools: ["named.read", "writeAny"],
          accounts: [{ accountId: "acc_work", ...write, tools: ["named.read"] }],
        },
      ]),
    ];
    for (const [index, grant] of grants.entries()) {
      const { id } = await createConnection(`Helper ${index}`, nothing);
      const asked = async (sent: AgentGrant) => {
        const { requestId, view } = await askGrant(id, sent);
        await withdraw(requestId);
        return card(view);
      };
      const shown = await asked(grant);
      const seen = new Set([JSON.stringify(grant)]);
      for (const next of changedValues(grant, pool)) {
        const { data } = AgentGrantSchema.safeParse(next);
        const text = JSON.stringify(data);
        if (!data || seen.has(text)) continue;
        seen.add(text);
        expect(await asked(data), `${JSON.stringify(grant)} → ${text}`).not.toBe(shown);
      }
      expect(seen.size).toBeGreaterThan(1);
      // What is saved is what the card was made from, and its own card then gives nothing more.
      const { requestId, view } = await askGrant(id, grant);
      expect(card(view)).toBe(shown);
      expect(await approve(requestId)).toMatchObject({ status: "done" });
      const [stored] = await connections.list(f.userId, { ids: [id] });
      expect(stored?.grant).toEqual(grant);
      const again = await askGrant(id, grant, stored!.grantRevision!);
      expect(again.view.gives).toBeNull();
      await withdraw(again.requestId);
    }
  }, 480_000);

  it("says files on a second computer, and shows a device that is gone", async ({
    storeFixture,
  }) => {
    const { approve, askGrant, connections, createConnection, database, ...s } =
      await setup(storeFixture);
    const { f, withdraw } = s;
    const { deviceId: macId } = await addMac(database, f.runnerId, "Studio Mac");
    const conn = await createConnection("Helper", nothing);
    const gone = createId("device");
    const missing = await askGrant(conn.id, selected([], { files: [gone] }));
    expect(missing.view.gives).toContain("files and commands on a device (shown below)");
    expect(values(missing.view)).toEqual([JSON.stringify(gone)]);
    // What it has now is all in the words, so none of it is repeated as data.
    expect(missing.view.rows.flatMap(({ current }) => current ?? [])).toEqual([]);
    await withdraw(missing.requestId);

    const files = selected([], { files: [macId] });
    const proposed = await askGrant(conn.id, files);
    expect(proposed.view).toMatchObject({
      gives: "It could also use files and commands on “Studio Mac”.",
      rows: [],
    });
    expect(await approve(proposed.requestId)).toMatchObject({ status: "done" });
    const [stored] = await connections.list(f.userId, { ids: [conn.id] });
    expect(stored?.grant).toEqual(files);

    // Of two with one name, the IDs say which it has now and which would come with it.
    const { deviceId: other } = await addMac(database, f.runnerId, "Studio Mac");
    const two = selected([], { files: [macId, other].sort() });
    const both = await askGrant(conn.id, two, stored!.grantRevision!);
    const twins = "files and commands on “Studio Mac” (which one is shown below).";
    expect(both.view).toMatchObject({
      gives: `It could also use ${twins}`,
      lines: [`It keeps ${twins}`, "It keeps nothing else."],
    });
    expect(values(both.view).sort()).toEqual([macId, other].map((id) => `"${id}"`).sort());
    expect(both.view.rows.flatMap(({ current }) => current ?? [])).toEqual([
      `Files\n  1: "${macId}"`,
    ]);
  });

  it("says files added under a device that is given whole", async ({ storeFixture }) => {
    const { askGrant, createConnection, database, f, homeDeviceId } = await setup(storeFixture);
    const { deviceId: macId } = await addMac(database, f.runnerId, "Studio Mac");
    for (const [deviceId, name] of [
      [homeDeviceId, "Home Mac"],
      [macId, "Studio Mac"],
    ]) {
      const device = [{ kind: "device", deviceId }];
      const conn = await createConnection(`Helper on ${name}`, selected(device));
      const { view } = await askGrant(conn.id, selected(device, { files: [deviceId] }));
      if (deviceId === homeDeviceId) expect(card(view)).not.toMatch(/files and commands/iu);
      else expect(card(view)).toMatch(new RegExp(`files and commands on “${name}”`, "iu"));
      expect(view.rows).toEqual([]);
    }
  });

  it("names a newly covered profile beside another device, and counts a new computer once", async ({
    storeFixture,
  }) => {
    const { connections, createConnection, database, f, homeDeviceId } = await setup(storeFixture);
    const { deviceId } = await addMac(database, f.runnerId, "Phone");
    await database
      .updateTable("devices")
      .set({ kind: "phone", platform: "android" })
      .where("id", "=", deviceId)
      .execute();
    await database
      .insertInto("browserProfiles")
      .values({
        id: createId("browserProfile"),
        ownerId: f.userId,
        name: "Personal",
        homeRunnerId: f.runnerId,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .execute();
    const screen = { kind: "device-thing", thing: "screen", deviceId, access: "read-write" };
    const computer = { kind: "device", deviceId: homeDeviceId };
    const update = async (before: AgentGrant) => {
      const connection = await createConnection("Helper", before);
      await connections.update(f.userId, {
        connectionId: connection.id,
        expectedRevision: 1,
        grant: selected([computer, screen]),
      });
      return database
        .selectFrom("agentAccessNotices")
        .select("body")
        .where("agentConnectionId", "=", connection.id)
        .orderBy("occurredAt", "desc")
        .executeTakeFirstOrThrow();
    };
    expect(
      await update(
        selected([
          { kind: "device-apps", deviceId: homeDeviceId },
          { kind: "guest-browser", deviceId: homeDeviceId },
          { ...screen, access: "read" },
        ]),
      ),
    ).toEqual({ body: "“Helper” can now use “Personal” and “Phone”" });
    expect(await update(selected([screen]))).toEqual({ body: "“Helper” can now use “Home Mac”" });
    expect(await update(selected([computer, { ...screen, tools: ["observe"] }]))).toEqual({
      body: "“Helper” can now use “Phone”",
    });
  });

  it("says a whole device as all of it, now and later, and not by what is on it today", async ({
    storeFixture,
  }) => {
    const { approve, askGrant, connections, createConnection, f, homeDeviceId } =
      await setup(storeFixture);
    const conn = await createConnection("Helper", nothing);
    const device = selected([{ kind: "device", deviceId: homeDeviceId }]);
    const proposed = await askGrant(conn.id, device);
    expect(proposed.view).toMatchObject({
      gives: "It could also use everything on “Home Mac”, except browsers made for other agents.",
      lines: [
        "It can use and copy every sign-in in browsers you share on this computer, now and later.",
        "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to.",
        "It keeps nothing else.",
        "“Everything” includes things added later.",
      ],
      rows: [],
    });
    expect(await approve(proposed.requestId)).toMatchObject({ status: "done" });
    const [stored] = await connections.list(f.userId, { ids: [conn.id] });
    expect(stored?.grant).toEqual(device);
  });

  it("says a plugin's own tools beside its accounts', and accounts on one computer", async ({
    storeFixture,
  }) => {
    const { askGrant, createConnection, database, f, homeDeviceId, withdraw } =
      await setup(storeFixture);
    const { pluginId } = await installMacPlugin(database, {
      owner: f.userId,
      deviceId: homeDeviceId,
      name: "Mailboxes",
    });
    const { deviceId: macId } = await addMac(database, f.runnerId, "Studio Mac");
    const conn = await createConnection("Helper", nothing);
    const accounts = [{ accountId: "acc_work", access: "read-write", tools: ["named.read"] }];
    const asked = async (terms: object, deviceId?: string) => {
      const { requestId, view } = await askGrant(
        conn.id,
        selected([
          {
            kind: "plugin",
            target: { kind: "installed", pluginId, ...(deviceId ? { deviceId } : {}) },
            access: "read-write",
            ...terms,
          },
        ]),
      );
      await withdraw(requestId);
      return view;
    };
    expect(card(await asked({ tools: ["named.read", "writeAny"], accounts }))).toContain(
      "Tools that need no account: only “named.read” and “writeAny”",
    );
    expect(card(await asked({ accounts }))).toContain("Tools that need no account: all");
    const onMac = await asked({ accounts }, macId);
    expect(card(onMac)).toContain("“named.read”");
    // The Home knows no account of this ID, so all that is chosen for the plugin is shown.
    expect(values(onMac).sort()).toEqual(
      ["plugin", "installed", pluginId, macId, "acc_work", "read-write", "named.read", "read-write"]
        .map((value) => JSON.stringify(value))
        .sort(),
    );
    expect(card(onMac)).not.toBe(card(await asked({}, macId)));
  });

  it("says that a plugin goes back to Allow, and what that clears", async ({ storeFixture }) => {
    const { approve, database, f, homeDeviceId, proposeDirect, setRule } =
      await setup(storeFixture);
    const { pluginId } = await installMacPlugin(database, {
      owner: f.userId,
      deviceId: homeDeviceId,
      name: "Calendar",
    });
    const plugin = { kind: "plugin", pluginId } as const;
    await setRule({ ...plugin, source: { kind: "plugin" }, rule: "refuse" });
    await setRule({
      ...plugin,
      source: { kind: "device", deviceId: homeDeviceId },
      rule: "refuse",
      tools: { kind: "readOnly" },
    });
    const proposed = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { ...plugin, source: { kind: "plugin" }, rule: null },
    });
    expect(proposed.view).toMatchObject({
      lines: [
        "“Calendar” (not from the catalog) would have no setting of its own.",
        "This would change too",
        "• “Calendar” (not from the catalog) would be allowed without asking",
        expect.stringMatching(
          /^• “Calendar” \(not from the catalog\) on “Home Mac” would be allowed /u,
        ),
      ],
      rows: [],
    });
    expect(proposed.view.gives).not.toBeNull();
    expect(await approve(proposed.requestId)).toMatchObject({ status: "done" });
    expect(
      await database
        .selectFrom("pluginAgentSettings")
        .select("decision")
        .where("ownerUserId", "=", f.userId)
        .where("pluginId", "=", pluginId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ decision: "allow" });
    expect(
      await database
        .selectFrom("pluginServers")
        .select(["accessRule", "accessLevel", "accessTools"])
        .where("pluginId", "=", pluginId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ accessRule: null, accessLevel: null, accessTools: null });
    // One that only takes away says so first.
    const less = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { ...plugin, source: { kind: "plugin" }, rule: "refuse" },
    });
    expect(less.view).toMatchObject({ sentence: "Let agents use less", gives: null, rows: [] });
  });

  it("says exactly what agents could do more or less with, for generated states and changes", async ({
    storeFixture,
  }) => {
    const { database, f, homeDeviceId, setRule } = await setup(storeFixture);
    const owner = f.userId;
    const { deviceId } = await addMac(database, f.runnerId, "Studio Mac");
    const { pluginId } = await installMacPlugin(database, {
      owner,
      deviceId: homeDeviceId,
      name: "Mailboxes",
    });
    await installOnAnotherMac(database, { owner, pluginId, deviceId });
    const labels: Record<string, string> = {
      [homeDeviceId]: "“Home Mac”",
      [deviceId]: "“Studio Mac”",
      [pluginId]: "“Mailboxes”",
      acc_one: "“Personal”",
      acc_two: "“Work”",
    };
    const app = { displayName: "Notes", bundleId: "com.apple.Notes", teamId: null };
    const at = (source: PluginSource) => ({ kind: "plugin", pluginId, source }) as const;
    const things: readonly (readonly [string, AccessTarget])[] = [
      ["Computer Use on “Studio Mac”", { kind: "apps", deviceId }],
      ["Files and commands on “Studio Mac”", { kind: "files", deviceId }],
      ["“Notes” (com.apple.Notes, no team ID) on “Studio Mac”", { kind: "app", deviceId, app }],
      ["“Mailboxes”", at({ kind: "plugin" })],
      ["“Mailboxes” with the account “Personal”", at({ kind: "account", accountId: "acc_one" })],
      ["“Mailboxes” with the account “Work”", at({ kind: "account", accountId: "acc_two" })],
      ["“Mailboxes” on “Home Mac”", at({ kind: "device", deviceId: homeDeviceId })],
      ["“Mailboxes” on “Studio Mac”", at({ kind: "device", deviceId })],
    ];
    const folders = [{ mode: "read" as const, path: "/Users/alex/Documents" }];
    /** What each thing really answers: read as it is when an agent uses it, not by the comparison. */
    const answers = async () => {
      const all = new Map<string, { decision: string; readOnly: boolean }>();
      const settings = await database
        .selectFrom("pluginAgentSettings")
        .select("accountRules")
        .where("ownerUserId", "=", owner)
        .where("pluginId", "=", pluginId)
        .executeTakeFirst();
      const saved = await database
        .selectFrom("deviceRules")
        .select("thing")
        .where("deviceId", "=", deviceId)
        .execute();
      const known: string[] = settings?.accountRules.map(({ accountId }) => accountId) ?? [];
      if (saved.length) known.push("app");
      for (const [name, target] of things) {
        const found = (await accessSubject(database, owner, target))!;
        const decision = found.reach ?? found.rule.decision;
        all.set(name, {
          decision,
          readOnly: decision !== "refuse" && found.rule.tools.kind === "readOnly",
        });
      }
      const { accessPolicy } = await database
        .selectFrom("devices")
        .select("accessPolicy")
        .where("id", "=", deviceId)
        .executeTakeFirstOrThrow();
      const { agents, browser } = deviceAccess(accessPolicy);
      for (const [name, is] of [
        ["Running tasks", agents],
        ["Opensteer’s browser", browser],
      ] as const)
        all.set(`${name} on “Studio Mac”`, {
          decision: is ? "allow" : "refuse",
          readOnly: false,
        });
      return { all, known };
    };
    // Fixed seed, so that a failure replays.
    let seed = 20261223;
    const pick = <T>(of: readonly T[]): T => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return of[(seed >>> 16) % of.length]!;
    };
    const rules = ["allow", "ask", "refuse", null] as const;
    const next = (): AccessChange => {
      const [name, target] = pick([["", { kind: "device", deviceId }] as const, ...things]);
      const tools = pick([undefined, undefined, { kind: "readOnly" }, { kind: "all" }]);
      return AccessChangeSchema.parse(
        name === ""
          ? {
              ...target,
              access: pick(["allow", "ask", "none"]),
              ...(pick([true, false, false]) ? { reset: true } : {}),
            }
          : target.kind === "plugin"
            ? { ...target, rule: pick(rules), ...(tools ? { tools } : {}) }
            : target.kind === "files"
              ? pick([
                  { ...target, rule: pick(rules), runTasks: pick([true, false]) },
                  { ...target, rule: "selected", folders },
                ])
              : { ...target, rule: pick(target.kind === "apps" ? [...rules, "selected"] : rules) },
      );
    };
    for (let round = 0; round < 80; round++) {
      const change = next();
      const before = await answers();
      const found = await accessRuleChange(database, owner, change);
      const card = new CardWords(async ({ id }) =>
        id && labels[id] ? { name: labels[id], plain: true, tells: true } : null,
      );
      const { lines } = await accessChangeWords(new Sent({ change }, "").at("change"), found, card);
      expect((await setRule(change)).outcome).toBe("saved");
      const after = await answers();
      const known = new Set([...before.known, ...after.known]);
      const own = things.find(
        ([, target]) => accessTargetKey(target) === accessTargetKey(accessChangeTarget(change)),
      )?.[0];
      const expected = [...after.all].flatMap(([name, now]) => {
        const then = before.all.get(name)!;
        // Nobody linked that account, and nothing is chosen for it or for that app: what they
        // answer is the plugin's own rule and the one for all apps, which are there themselves.
        const id = name.includes("“Personal”")
          ? "acc_one"
          : name.includes("“Work”")
            ? "acc_two"
            : name.includes("“Notes”")
              ? "app"
              : null;
        if (id && name !== own && !known.has(id)) return [];
        if (JSON.stringify(then) === JSON.stringify(now)) return [];
        const sent =
          now.decision !== "refuse" && "tools" in change && change.tools?.kind === "readOnly";
        if (
          name === own &&
          "rule" in change &&
          change.rule === now.decision &&
          sent === now.readOnly
        )
          return [];
        const text = {
          allow: "be allowed without asking",
          ask: "be allowed only after asking you",
          refuse: "not be allowed",
          selected: name.startsWith("Files")
            ? "be limited to “/Users/alex/Documents” (read only)"
            : "be limited to the apps you picked",
        }[now.decision];
        const tools = now.readOnly
          ? ", with only its read-only tools"
          : then.readOnly && now.decision !== "refuse"
            ? ", with all its tools"
            : "";
        return [`• ${name} would ${text}${tools}`];
      });
      expect(
        lines.filter((line) => line.startsWith("•")).sort(),
        `round ${round}: ${JSON.stringify(change)}`,
      ).toEqual(expected.sort());
    }
  }, 120_000);

  it("reports a Files refusal on the main computer as a known failure", async ({
    storeFixture,
  }) => {
    const { f, homeDeviceId, setRule } = await setup(storeFixture);
    const result = await runCommandEffect({
      row: commandTable["access.set"] as CommandRow,
      attempts: undefined,
      attempt: {
        type: "access.set",
        requestedBy: f.userId,
        callerKey: "files",
        idempotencyKey: randomUUID(),
        connectionId: null,
      },
      act: () => setRule({ kind: "files", deviceId: homeDeviceId, rule: "allow" }),
    });
    expect(result).toMatchObject({
      status: "failed",
      error: { code: "bad_request", message: "Files cannot be changed on this device." },
    });
  });

  it("refuses an impossible Files change before asking the person", async ({ storeFixture }) => {
    const { homeDeviceId, proposeDirect } = await setup(storeFixture);
    await expect(
      proposeDirect({
        type: "access.set",
        idempotencyKey: randomUUID(),
        change: { kind: "files", deviceId: homeDeviceId, rule: "allow" },
      }),
    ).rejects.toMatchObject({
      code: "bad_request",
      message: "Files cannot be changed on this device.",
    });
  });

  it("settles a Files request already pending when the Home becomes known", async ({
    storeFixture,
  }) => {
    const { approve, database, homeDeviceId, proposeDirect } = await setup(storeFixture);
    const markGone = (removedAt: Date | null) =>
      database.updateTable("devices").set({ removedAt }).where("id", "=", homeDeviceId).execute();
    await markGone(new Date());
    const { requestId } = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "files", deviceId: homeDeviceId, rule: "allow" },
    });
    await markGone(null);
    await expect(approve(requestId)).rejects.toMatchObject({ reason: "request-changed" });
    expect(await approve(requestId)).toMatchObject({ status: "failed", code: "bad_request" });
  });

  it("keeps the question where allowing one thing changes another, and says each thing once", async ({
    storeFixture,
  }) => {
    const { approve, createConnection, database, f, proposeDirect, setRule, store } =
      await setup(storeFixture);
    const { deviceId } = await addMac(database, f.runnerId, "Studio Mac");
    const files = { kind: "files", deviceId } as const;
    await setRule({ ...files, rule: "ask", runTasks: true });
    await createConnection("Codex", { scope: "everything" });
    const { requestId, request, view } = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { ...files, rule: "allow" },
    });
    const question = "Let this task use files and commands on “Studio Mac”";
    const tasks = "• Running tasks on “Studio Mac” would be allowed without asking";
    const covers = "It also covers “Codex”.";
    expect(view).toMatchObject({
      sentence: question,
      gives: null,
      lines: ["This would change too", tasks],
      covers,
      rows: [],
    });
    // What a chat or an older reader is given says the same, and each of it once.
    if (request.presentation.kind !== "form") throw new Error("Expected a question");
    const said = request.presentation.detail ?? "";
    for (const text of [question, "This would change too", tasks, covers])
      expect(said.split(text), text).toHaveLength(2);

    // Tasks that may not run there any more are another card.
    const read = (await store.requests.revision(requestId))!;
    await setRule({ ...files, rule: "ask", runTasks: false });
    await expect(approve(requestId, read)).rejects.toMatchObject({ reason: "request-changed" });
    expect(commandRequestView((await store.requests.get(requestId))!)).toMatchObject({
      sentence: question,
      lines: [],
    });
    expect(await approve(requestId)).toMatchObject({ status: "done" });
  });

  it("always says that new code runs, whatever comes with it", async ({ storeFixture }) => {
    const { database, f, homeDeviceId, proposeDirect, withdraw } = await setup(storeFixture);
    const { pluginId } = await installMacPlugin(database, {
      owner: f.userId,
      deviceId: homeDeviceId,
      name: "Helper",
    });
    const publish = {
      type: "plugins.publish" as const,
      pluginId,
      name: "Helper",
      parts: { sandbox: { path: "helper" } },
    };
    const code = "Its new code runs with all the access this plugin has.";
    const without = await proposeDirect({ ...publish, idempotencyKey: randomUUID() });
    expect(without.view.gives).toBe(code);
    await withdraw(without.requestId);

    const grant = selected([], { tasks: true, files: [homeDeviceId] });
    await commitPersonalMutation(database, async (tx) => {
      const bind = await new AgentConnectionStore(tx).preparePluginBindingCommit(tx, {
        userId: f.userId,
        pluginId,
        originConnectionId: null,
        subject: { kind: "person" },
        connection: { grant, accessMode: "auto" },
        widening: "person",
      });
      await bind?.(pluginId, 1);
    });
    const same = await proposeDirect({
      ...publish,
      idempotencyKey: randomUUID(),
      connection: { grant, accessMode: "auto" },
    });
    expect(same.view.gives).toBe(code);
    expect(same.request.command?.command.connection).toMatchObject({
      grant: selected([], { tasks: true }),
    });
    expect(card(same.view)).not.toContain("Home Mac");
    expect(same.view.lines).toContain(
      "It keeps your tasks, including files and commands on the main computer.",
    );
    await withdraw(same.requestId);
    const wider = await proposeDirect({
      ...publish,
      idempotencyKey: randomUUID(),
      connection: { grant: { scope: "everything" }, accessMode: "auto" },
    });
    expect(wider.view.gives).toBe(code);
    expect(wider.view.lines[0]).toBe(
      "It could also use everything you allow, except browsers made for other agents.",
    );
  });

  it("tells two apps apart by their kind and by which identifier it is", async ({
    storeFixture,
  }) => {
    const { database, homeDeviceId, proposeDirect, withdraw } = await setup(storeFixture);
    type App = Extract<AccessChange, { kind: "app" }>["app"];
    const asked = async (app: Extract<App, { platform: "windows" | "linux" }>) => {
      await database
        .updateTable("devices")
        .set({ platform: app.platform })
        .where("id", "=", homeDeviceId)
        .execute();
      const { requestId, view } = await proposeDirect({
        type: "access.set",
        idempotencyKey: randomUUID(),
        change: { kind: "app", deviceId: homeDeviceId, app, rule: "allow" },
      });
      await withdraw(requestId);
      return view;
    };
    const windows = {
      platform: "windows",
      appUserModelId: "Vendor.App!Main",
      packageFamily: null,
      executableIdentity: "C:\\Program Files\\App\\app.exe",
      publisherIdentity: "CN=Vendor",
      displayName: "App",
    } as const;
    const packaged = await asked({ ...windows, kind: "packaged" });
    expect(values(packaged)).toContain(JSON.stringify("packaged"));
    expect(card(packaged)).not.toBe(card(await asked({ ...windows, kind: "desktop" })));
    const linux = {
      platform: "linux",
      executableIdentity: "/usr/bin/app",
      displayName: "App",
    } as const;
    const id = "org.example.App";
    expect(card(await asked({ ...linux, desktopId: id, packageIdentity: null }))).not.toBe(
      card(await asked({ ...linux, desktopId: null, packageIdentity: id })),
    );
  });

  it("tells tasks apart whose titles a person could take for one, in any script and any database", async ({
    storeFixture,
  }) => {
    const { database, f, proposeDirect, withdraw } = await setup(storeFixture);
    const other = `thr_${randomUUID()}`;
    await sql`insert into threads select (jsonb_populate_record(null::threads,
      to_jsonb(t) || jsonb_build_object('id', ${other}::text, 'order_key', t.order_key || '1'))).*
      from threads t where t.id = ${f.threadId}`.execute(database);
    const entitle = (id: string, title: string) =>
      database
        .updateTable("threads")
        .set({ title })
        .where("id", "=", id as never)
        .execute();
    /** What the card says beside the task's ID, or nothing where its title tells it. */
    const said = async (title: string, beside: string) => {
      await entitle(f.threadId, title);
      await entitle(other, beside);
      const { requestId, view } = await proposeDirect({
        type: "thread.access.update",
        idempotencyKey: randomUUID(),
        threadId: f.threadId,
        accessMode: "full-access",
      });
      await withdraw(requestId);
      return view.rows.find(({ value }) => value === JSON.stringify(f.threadId))?.name ?? null;
    };
    const apart = /started (?:to|yester)day/u;
    for (const [title, beside] of [
      ["Café", "CAFE"],
      ["東京 タスク", "東京タスク"],
      // They differ in vowel signs alone, which some locales count as letters.
      ["مُحَمَّد", "محمد"],
      ["שָׁלוֹם", "שלום"],
      ["ที่", "ท"],
      ["कि", "की"],
      ["ΟΔΟΣ", "οδος"],
      ["Gmai\u0142 \u00d8\u0110", "gmail od"],
      ["\u0126\u0166", "\u0127\u0167"],
    ] as const) {
      expect(await said(title, beside), `${title} beside ${beside}`).toMatch(apart);
      expect(await said(beside, title), `${beside} beside ${title}`).toMatch(apart);
    }
    // One that is only written in the same script is another title.
    expect(await said("東京", "大阪")).toBeNull();
  });

  it("tells plugins of one name apart, and lets no name pass for another", async ({
    storeFixture,
  }) => {
    const { askGrant, createConnection, database, f, homeDeviceId, proposeDirect, withdraw } =
      await setup(storeFixture);
    const install = async (name: string, bundle: string) =>
      (
        await installMacPlugin(database, {
          owner: f.userId,
          deviceId: homeDeviceId,
          name,
          bundleId: `com.opensteer.plugin.${bundle}`,
        })
      ).pluginId;
    const [one, two] = [await install("Gmail", "gmail1"), await install("Gmail", "gmail2")];
    const conn = await createConnection("Bot", nothing);
    const asked = async (pluginId: string) => {
      const target = { kind: "installed", pluginId };
      const { requestId, view } = await askGrant(
        conn.id,
        selected([{ kind: "plugin", target, access: "read-write" }]),
      );
      await withdraw(requestId);
      return view;
    };
    // Both are an agent's: only their IDs tell them apart, so those are shown, and when each came.
    for (const pluginId of [one, two]) {
      const view = await asked(pluginId);
      expect(view.rows.find(({ value }) => value === JSON.stringify(pluginId))?.name).toMatch(
        /^“Gmail” \(not from the catalog\), added (?:to|yester)day /u,
      );
      // With all that is chosen for it, so nobody has to guess which of them that is for.
      expect(values(view).sort()).toEqual(
        ["plugin", "installed", pluginId, "read-write"]
          .map((value) => JSON.stringify(value))
          .sort(),
      );
    }
    // One from the catalog has the name to itself, and the copy is called what it is.
    await database
      .updateTable("pluginAgentSettings")
      .set({ author: "catalog" })
      .where("pluginId", "=", one)
      .execute();
    expect(await asked(one)).toMatchObject({ gives: "It could also use “Gmail”: all tools." });
    expect(await asked(two)).toMatchObject({
      gives: "It could also use “Gmail” (not from the catalog): all tools.",
      rows: [],
    });

    const allow = async (pluginId: string, terms: object = {}) => {
      const { requestId, view } = await proposeDirect({
        type: "access.set",
        idempotencyKey: randomUUID(),
        change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "allow", ...terms },
      });
      await withdraw(requestId);
      return view;
    };
    // A name cut to fit is not that name, nor is one with a letter of another alphabet.
    const prefix = "A".repeat(80);
    for (const [name, bundle] of [
      [`${prefix} SAFE`, "long1"],
      [`${prefix} DANGEROUS`, "long2"],
      ["Gma\u0456l", "lookalike"],
    ] as const) {
      const pluginId = await install(name, bundle);
      const view = await allow(pluginId);
      expect(values(view)).toContain(JSON.stringify(pluginId));
      for (const line of view.lines.filter((text) => text.includes(name.slice(0, 40))))
        expect(line).toContain(`(${pluginId})`);
    }
    // A look-alike of the closing quotation mark ends no name.
    const spoof = "read❞). It takes away everything. (❝Gma\u0456l";
    const view = await allow(two, { tools: { kind: "selected", names: [spoof] } });
    expect(values(view)).toContain(JSON.stringify(spoof));
    // Anywhere else it is quoted as data, whole.
    expect(view.lines.join(" ").replaceAll(JSON.stringify(spoof), "")).not.toContain(
      "It takes away everything",
    );
  }, 60_000);

  it("holds a yes to what was compared as its card was written, though that reads the same", async ({
    storeFixture,
  }) => {
    const { createConnection, database, f, homeDeviceId, setRule, ...s } =
      await setup(storeFixture);
    const { approve, proposeDirect, store, withdraw } = s;
    const { deviceId, runnerId } = await addMac(database, f.runnerId, "Studio Mac");
    const install = (name: string, build: number, pluginId?: string) =>
      installMacPlugin(database, {
        owner: f.userId,
        deviceId: homeDeviceId,
        name,
        bundleId: `com.opensteer.plugin.${name.toLowerCase()}`,
        build,
        pluginId,
      });
    const { pluginId } = await install("Mailboxes", 1);
    await installOnAnotherMac(database, { owner: f.userId, pluginId, deviceId });
    const plugin = { kind: "plugin", pluginId, source: { kind: "plugin" } } as const;
    const copy = { kind: "plugin", pluginId, source: { kind: "device", deviceId } } as const;
    await setRule({ ...plugin, rule: "ask" });
    const code = (await install("Notes", 1)).pluginId;
    const connection = { grant: { scope: "everything" }, accessMode: "auto" };
    const agent = await createConnection("Research", nothing);
    const cases: readonly (readonly [object, () => Promise<unknown>])[] = [
      // The person turns it off on one computer, which this would write over.
      [
        { type: "access.set", change: { ...plugin, rule: "allow" } },
        () => setRule({ ...copy, rule: "refuse" }),
      ],
      // Another version comes, which is the one that would get this.
      [
        { type: "plugins.connection.set", pluginId: code, connection },
        () => install("Notes", 2, code),
      ],
      [
        {
          type: "plugins.publish",
          pluginId: code,
          name: "Notes",
          parts: { sandbox: { path: "notes" } },
          connection,
        },
        () => install("Notes", 3, code),
      ],
      // There is more on the computer it would get whole.
      [
        {
          type: "connection.update",
          connectionId: agent.id,
          expectedRevision: 1,
          grant: selected([{ kind: "device", deviceId }]),
        },
        () =>
          database
            .insertInto("browserProfiles")
            .values({
              id: `bpr_${randomUUID()}` as never,
              ownerId: f.userId,
              homeRunnerId: runnerId,
              name: "Work",
              createdAt: new Date(),
              updatedAt: new Date(),
            })
            .execute(),
      ],
      [
        { type: "thread.access.update", threadId: f.threadId, accessMode: "full-access" },
        () =>
          database
            .updateTable("threads")
            .set({ accessMode: "approval-required" })
            .where("id", "=", f.threadId)
            .execute(),
      ],
    ];
    for (const [command, meanwhile] of cases) {
      const said = JSON.stringify(command);
      const { requestId, view } = await proposeDirect({
        ...command,
        idempotencyKey: randomUUID(),
      } as HostApiCommand);
      const read = (await store.requests.revision(requestId))!;
      await meanwhile();
      await expect(approve(requestId, read), said).rejects.toMatchObject({
        reason: "request-changed",
      });
      // Written anew, so that the next yes is to what is there now.
      expect(await store.requests.revision(requestId), said).not.toBe(read);
      expect(card(commandRequestView((await store.requests.get(requestId))!)!), said).toBe(
        card(view),
      );
      await withdraw(requestId);
    }
  }, 120_000);

  it("takes a command for the same in whatever order its keys were sent", async ({
    storeFixture,
  }) => {
    const { approve, createConnection, database, f, homeDeviceId, proposeDirect } =
      await setup(storeFixture);
    const { deviceId } = await addMac(database, f.runnerId, "Studio Mac");
    const { pluginId } = await installMacPlugin(database, {
      owner: f.userId,
      deviceId: homeDeviceId,
      name: "Calendar",
    });
    const agent = await createConnection("Research", nothing);
    for (const command of [
      {
        change: {
          rule: "selected",
          folders: [{ path: "/Users/alex/Documents", mode: "read" }],
          deviceId,
          kind: "files",
        },
        type: "access.set",
      },
      {
        grant: {
          tasks: false,
          resources: [{ target: { pluginId, kind: "installed" }, kind: "plugin", access: "read" }],
          scope: "selected",
        },
        expectedRevision: 1,
        connectionId: agent.id,
        type: "connection.update",
      },
    ]) {
      const { requestId } = await proposeDirect({
        ...command,
        idempotencyKey: randomUUID(),
      } as unknown as HostApiCommand);
      expect(await approve(requestId), command.type).toMatchObject({ status: "done" });
    }
  }, 60_000);

  it("names every agent a change gives something, with however little of the thing", async ({
    storeFixture,
  }) => {
    const { createConnection, database, f, homeDeviceId, proposeDirect, setRule, withdraw } =
      await setup(storeFixture);
    const { deviceId: mac } = await addMac(database, f.runnerId, "Studio Mac");
    const { deviceId: phone } = await addMac(database, f.runnerId, "My iPhone");
    await database
      .updateTable("devices")
      .set({ kind: "phone", platform: "ios" })
      .where("id", "=", phone)
      .execute();
    const { pluginId } = await installMacPlugin(database, {
      owner: f.userId,
      deviceId: homeDeviceId,
      name: "Mailboxes",
    });
    const app = { displayName: "Notes", bundleId: "com.apple.Notes", teamId: null };
    const read = { access: "read" } as const;
    const target = { kind: "installed", pluginId };
    for (const [name, resource] of [
      ["Photos", { kind: "device-thing", deviceId: phone, thing: "photos", ...read }],
      ["App", { kind: "device-thing", deviceId: mac, thing: deviceThingKey(app), app, ...read }],
      [
        "Account",
        { kind: "plugin", target, ...read, accounts: [{ accountId: "acc_one", ...read }] },
      ],
      // Named for none of these: it has something else, or nothing of it.
      ["Browser", { kind: "guest-browser", deviceId: homeDeviceId }],
      ["Taken out", { kind: "plugin", target, ...read, tools: [] }],
    ] as const)
      await createConnection(name, selected([resource]));
    const plugin = { kind: "plugin", pluginId, source: { kind: "plugin" } } as const;
    const account = (accountId: string) =>
      ({ ...plugin, source: { kind: "account", accountId } }) as const;
    await setRule({ kind: "device", deviceId: phone, access: "none" });
    await setRule({ kind: "device", deviceId: mac, access: "none" });
    await setRule({ ...plugin, rule: "refuse" });
    for (const [change, covers] of [
      [{ kind: "device", deviceId: phone, access: "ask" }, ["“Photos”"]],
      [{ kind: "photos", deviceId: phone, rule: "allow" }, ["“Photos”"]],
      [{ kind: "calendar", deviceId: phone, rule: "allow" }, []],
      [{ kind: "device", deviceId: mac, access: "ask" }, ["“App”"]],
      [{ kind: "apps", deviceId: mac, rule: "allow" }, ["“App”"]],
      [{ ...plugin, rule: "ask" }, ["“Account”"]],
      [{ ...account("acc_one"), rule: "allow" }, ["“Account”"]],
    ] as const) {
      const { request, requestId, view } = await proposeDirect({
        type: "access.set",
        idempotencyKey: randomUUID(),
        change,
      } as HostApiCommand);
      const said = JSON.stringify(change);
      expect(request.command?.alsoCovers, said).toEqual(covers);
      // A phone has no Computer Use for anyone to be asked about.
      if ("deviceId" in change && change.deviceId === phone)
        expect(card(view), said).not.toContain("Computer Use");
      await withdraw(requestId);
    }
  }, 60_000);

  it("asks again when someone else comes to be covered, and not for a plugin's next version", async ({
    storeFixture,
  }) => {
    const {
      approve,
      createConnection,
      database,
      f,
      homeDeviceId,
      plugins,
      run,
      service,
      setRule,
      store,
    } = await setup(storeFixture);
    const { pluginId } = await installMacPlugin(database, {
      owner: f.userId,
      deviceId: homeDeviceId,
      name: "Calendar",
    });
    const target = { kind: "plugin", pluginId, source: { kind: "plugin" } } as const;
    await setRule({ ...target, rule: "ask" });
    const access = new AccessAsk(database, () => service);
    const wait = await access.ask(run, target, { callKey: "ask-1", reason: "Check events" });
    expect(wait?.status).toBe("pending");
    const requestId = wait!.requestId;
    const read = (await store.requests.revision(requestId))!;
    const covers = async () => (await store.requests.get(requestId))!.command?.alsoCovers;
    expect(await covers()).toEqual([]);

    // A connected agent that can use everything joins while the card is open.
    await createConnection("Unreviewed Bot", { scope: "everything" });
    await expect(approve(requestId, read)).rejects.toMatchObject({ reason: "request-changed" });
    expect(await covers()).toEqual(["“Unreviewed Bot”"]);
    const readAgain = (await store.requests.revision(requestId))!;

    // Whoever allows a plugin allows its later versions too.
    await installMacPlugin(database, {
      owner: f.userId,
      deviceId: homeDeviceId,
      name: "Calendar",
      pluginId,
      build: 2,
    });
    expect((await plugins.get(f.userId, pluginId))?.activeVersion).toBe(2);
    expect(await approve(requestId, readAgain)).toMatchObject({ status: "done" });
  }, 60_000);

  it("asks again when the tools a rule inherits change, and saves nothing over a change since", async ({
    storeFixture,
  }) => {
    const { approve, database, f, homeDeviceId, proposeDirect, setRule, store } =
      await setup(storeFixture);
    const { pluginId } = await installMacPlugin(database, {
      owner: f.userId,
      deviceId: homeDeviceId,
      name: "Calendar",
    });
    const plugin = { kind: "plugin", pluginId } as const;
    const every = { ...plugin, source: { kind: "plugin" } } as const;
    const accountId = `acc_${randomUUID()}`;
    await setRule({ ...every, rule: "ask", tools: { kind: "readOnly" } });
    const { requestId, view } = await proposeDirect({
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { ...plugin, source: { kind: "account", accountId }, rule: "allow" },
    });
    const limited = /would be allowed without asking, with only its read-only tools$/u;
    expect(view.lines).toContainEqual(expect.stringMatching(limited));
    const read = (await store.requests.revision(requestId))!;
    const rule = async () =>
      (
        await database
          .selectFrom("pluginAgentSettings")
          .select("accountRules")
          .where("ownerUserId", "=", f.userId)
          .where("pluginId", "=", pluginId)
          .executeTakeFirstOrThrow()
      ).accountRules.find((row) => row.accountId === accountId);

    await setRule({ ...every, tools: { kind: "all" } });
    await expect(approve(requestId, read)).rejects.toMatchObject({ reason: "request-changed" });
    expect(await rule()).toBeUndefined();
    const again = commandRequestView((await store.requests.get(requestId))!)!;
    expect(again.lines).not.toContainEqual(expect.stringMatching(limited));

    // Changed after the Allow began and before it is saved: a conflict, and nothing is stored.
    const outcome = await approve(requestId, undefined, () =>
      setRule({ ...every, tools: { kind: "readOnly" } }),
    );
    expect(outcome).toMatchObject({ status: "failed" });
    expect(await rule()).toBeUndefined();
  }, 60_000);

  it("shows every value of a rule it can't compare with anything stored", async ({
    storeFixture,
  }) => {
    const { homeDeviceId, proposeDirect } = await setup(storeFixture);
    // A known refusal needs no card. A missing comparison must still hide no values.
    const command = {
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "device", deviceId: homeDeviceId, access: "none" },
    } as const;
    await expect(proposeDirect(command)).rejects.toMatchObject({
      code: "bad_request",
      message: "Agents can always use the computer they run on.",
    });
    const { request, view } = await proposeDirect({
      ...command,
      change: { ...command.change, deviceId: createId("device") },
    });
    expect(view.rows).toHaveLength(commandReviewFields(request.command!.command).length);
  });
});
