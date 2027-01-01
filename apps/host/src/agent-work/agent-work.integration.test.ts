import { PluginToolHandlers } from "../mcp/handlers/plugins.js";
import { createWorld } from "../devices/computer-use-journey.test-support.js";
import { DeviceToolHandlers } from "../mcp/handlers/devices.js";
import { agentWorkComputerKey, endAgentWorkComputers } from "../devices/device-service.js";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { macAppTarget } from "../mcp/device-things.test-support.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  AgentOperationIdSchema,
  AgentConnectionIdSchema,
  BrowserSessionIdSchema,
  DeviceIdSchema,
  RequestIdSchema,
  ToolBlockedError,
  agentOperationEndingSentence,
  agentOperationEndingWords,
  agentWorkIdleMs,
  createId,
  hiddenTargetMessage,
  type AgentGrant,
  type AgentLive,
  type AgentOperationTarget,
  type BrowserProfileId,
  type RequestId,
  type TabId,
  type ThreadAccessMode,
  OpensteerError,
  type Tab,
} from "@opensteer/core";
import { agentTools, connectionDirectTools } from "@opensteer/agent-tools";
import { connectedAgentsNow, operationRow } from "@opensteer/client/host";
import {
  AgentConnectionStore,
  admitAgentOperation,
  admitCommand,
  NotificationStore,
  TabStore,
  agentOperationRequestLifetimeMs,
  agentStoppedMessage,
  agentWorkBinding,
  listAgentOperations,
  openAgentWork,
  signInChangeTool,
  signInCopyTool,
  signInQuestionTool,
} from "@opensteer/database";
import {
  createStoreFixture,
  describeStore,
  publishTestPlugin,
} from "@opensteer/database/test-support/store";
import type { RealtimeHub } from "@opensteer/orchestration";
import { expect, vi } from "vitest";
import pg from "pg";
import { sql } from "kysely";
import { z } from "zod";
import { withTimeout } from "@opensteer/shared/withTimeout";

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { HostedCdp } from "../browser/hosted-cdp.js";
import { page as hostedPage } from "../browser/hosted-browser.test-support.js";
import { NotificationDispatcher } from "../notifications/notification-dispatcher.js";
import { BrowserReplService } from "../browser-use/browser-repl-service.js";

import {
  browserConnectCompletedNext,
  BrowserScriptConfinement,
  BrowserToolHandlers,
  type BrowserToolPorts,
} from "../mcp/handlers/browser.js";
import { AgentPersonTools } from "../mcp/handlers/agent-person.js";
import { ScreenTools } from "../mcp/handlers/screens.js";
import { TabToolHandlers } from "../mcp/handlers/tabs.js";
import { CommandTools } from "../mcp/handlers/commands.js";
import { commandActivity } from "../commands/activity.js";
import { createConnectionRpcHandlers } from "../mcp/connections/connection-routes.js";
import {
  clients,
  commands,
  connection,
  errorText,
  fixtureRunScope,
  runClient,
  serveMcp,
  lastService,
} from "../mcp/connection-caller.test-support.js";
import type { TabServicePort } from "../tabs/ports.js";
import {
  AgentWorkService,
  AgentOperationFailure,
  type DirectOperation,
  OperationOutcomeUnknown,
  connectionCleanupEnding,
  operationArgumentDigest,
} from "./agent-work-service.js";
import { directResult } from "../mcp/handlers/direct.js";
import { createPersonalReads } from "../server/personal-reads.js";

type Fixture = Awaited<ReturnType<typeof createStoreFixture>>;
const profile = createId("browserProfile") as BrowserProfileId;
const other = createId("browserProfile") as BrowserProfileId;
const granted: AgentGrant = {
  scope: "selected",
  tasks: false,
  resources: [{ kind: "browser-profile", profileId: profile }],
};
const page = (profileId: BrowserProfileId) => ({
  kind: "page" as const,
  url: "https://example.test/",
  profileId,
});
// Older stores and future clients can supply names outside the current tool set.
const legacyOpen = "tab_open" as DirectOperation<unknown>["tool"];
const script = { profileId: profile, code: 'print("done")' };

function recordingExecutor() {
  let hold: Promise<void> | null = null;
  let entered: (() => void) | null = null;
  let ignoresAbort = false;
  const execute = async (signal?: AbortSignal) => {
    entered?.();
    if (hold && ignoresAbort) await hold;
    else if (hold) {
      const aborted = new Promise<never>((_, reject) =>
        signal?.addEventListener("abort", () => reject(new OperationOutcomeUnknown()), {
          once: true,
        }),
      );
      await Promise.race([hold, aborted]);
    }
  };
  const runBrowserScript = vi.fn<BrowserToolPorts["scripts"]["runBrowserScript"]>(
    async ({ signal }) => {
      await execute(signal);
      return { content: [{ type: "text", text: "done" }] };
    },
  );
  return {
    execute,
    runBrowserScript,
    holdNext(options: { readonly ignoreAbort?: boolean } = {}) {
      const release = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      ignoresAbort = options.ignoreAbort === true;
      hold = release.promise;
      entered = () => started.resolve();
      return { started: started.promise, release: () => release.resolve() };
    },
  };
}

async function setUp(
  storeFixture: Fixture,
  key: string,
  options: {
    readonly accessMode?: ThreadAccessMode;
    readonly linkOrigin?: () => string;
    readonly holdMs?: number;
    readonly grant?: AgentGrant;
    readonly run?: Awaited<ReturnType<Fixture["startRunFixture"]>>;
    readonly browserConnect?: Pick<BrowserToolPorts, "issueTicket"> &
      Pick<BrowserToolPorts["tabs"], "open" | "bindBrowserScript">;

    readonly profiles?: BrowserToolPorts["profiles"];
    readonly commands?: CommandTools;
    readonly plugins?: (
      agentWork: AgentWorkService,
    ) => NonNullable<Parameters<typeof serveMcp>[1]>["plugins"];
    /** Whether it can ask the person. */
    readonly person?: true;
    /** Its open screens, answering as an app would. */
    readonly screens?: ConstructorParameters<typeof ScreenTools>[0]["realtime"];
    readonly authorizeShow?: TabServicePort["authorizeShow"];
    /** What a closed binding holds open elsewhere, as the runtime closes it. */
    readonly closeBinding?: (bindingId: string, reason: string) => void | Promise<void>;
    /** What `discover` reads, where a test holds it open. */
    readonly discoverSources?: Parameters<typeof serveMcp>[1] extends infer O
      ? O extends { readonly discoverSources?: infer D }
        ? D
        : never
      : never;
  } = {},
) {
  const f = options.run ?? (await storeFixture.startRunFixture(key));
  await storeFixture.database
    .insertInto("browserProfiles")
    .values([
      {
        archivedAt: null,
        id: profile,
        name: "Work",
        ownerId: f.userId,
        homeRunnerId: f.runnerId,
        purpose: "person",
      },
      {
        archivedAt: null,
        id: other,
        name: "Other",
        ownerId: f.userId,
        homeRunnerId: f.runnerId,
        purpose: "person",
      },
    ])
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();
  const recorded = recordingExecutor();
  // What the person who owns the Home is told the agent is doing now, in order.
  const told: AgentLive[] = [];
  const agentWork = new AgentWorkService({
    store: storeFixture.store,
    holdMs: options.holdMs ?? 0,
    onLiveWork: (_ownerUserId, notice) => told.push(notice),
    ...(options.closeBinding ? { closeBinding: options.closeBinding } : {}),
  });
  const unexpectedTabOperation = () => {
    throw new Error("This fixture runs scripts by profile ID.");
  };
  const tabs: TabServicePort & Pick<BrowserToolPorts["tabs"], "bindBrowserScript"> = {
    list: async () => ({ tabs: [], groups: [], pinnedTabIds: [], nextCursor: null }),
    open: options.browserConnect?.open ?? unexpectedTabOperation,
    connectionTab: unexpectedTabOperation,
    bindBrowserScript: options.browserConnect?.bindBrowserScript ?? unexpectedTabOperation,
    close: unexpectedTabOperation,
    reopen: unexpectedTabOperation,
    activate: unexpectedTabOperation,
    organize: unexpectedTabOperation,
    updateGroup: unexpectedTabOperation,
    deleteGroup: unexpectedTabOperation,
    closeGroup: unexpectedTabOperation,
    executeCommand: unexpectedTabOperation,
    get: unexpectedTabOperation,
    bootstrap: unexpectedTabOperation,
    requireOpenPage: unexpectedTabOperation,
    authorizeShow: options.authorizeShow ?? unexpectedTabOperation,
    authorizeBind: unexpectedTabOperation,
    pluginsChanged: unexpectedTabOperation,
  };
  const home = { runnerId: createId("runner"), name: "Mac" };
  const url = await serveMcp(storeFixture, {
    ...(options.linkOrigin ? { linkOrigin: options.linkOrigin } : {}),
    ...(options.commands ? { commands: options.commands } : {}),
    ...(options.plugins ? { plugins: options.plugins(agentWork) } : {}),
    ...(options.screens
      ? {
          screens: new ScreenTools({
            database: storeFixture.database as never,
            store: storeFixture.store,
            realtime: options.screens,
            tabs,
            work: agentWork,
          }),
        }
      : {}),
    ...(options.discoverSources ? { discoverSources: options.discoverSources } : {}),
    ...(options.person
      ? {
          agentPerson: new AgentPersonTools({
            agentWork,
            tabs,
            store: storeFixture.store,
            browser: {} as never,
            logins: {} as never,
          }),
        }
      : {}),
    browserProfiles: [{ id: profile, name: "Work", home: null }],
    tabHandlers: new TabToolHandlers(tabs, agentWork),
    browser: new BrowserToolHandlers({
      agentWork,
      tabs,
      scripts: recorded,
      confinement: new BrowserScriptConfinement(),
      profiles:
        options.profiles ??
        (async () => [
          { id: profile, name: "Work", home },
          { id: other, name: "Other", home },
        ]),
      requireDevice: async () => DeviceIdSchema.parse(home.runnerId),
      issueTicket: options.browserConnect?.issueTicket ?? unexpectedTabOperation,
      browserConnectionOrigin: () => "https://home.example.test",
    }),
  });
  const agent = await connection(storeFixture.store, url, {
    userId: f.userId,
    accessMode: options.accessMode ?? "full-access",
    grant: options.grant ?? granted,
  });
  const call = async (name: string, args: Record<string, unknown>, client = agent.client) => {
    const result = await client.callTool({ name, arguments: args });
    return result;
  };
  const ok = async (name: string, args: Record<string, unknown>, client = agent.client) => {
    const result = await call(name, args, client);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result.structuredContent as Record<string, unknown>;
  };
  // These cases keep the executor observable after Disconnect closes the MCP transport.
  const direct = (operationKey: string) =>
    agentWork.run({
      ownerUserId: f.userId,
      agentConnectionId: agent.id,
      operationKey,
      tool: legacyOpen,
      input: { target: page(profile) },
      target: {
        grant: { kind: "browser-profile", profileId: profile },
        name: "Work",
        device: null,
      },
      effect: "write",
      calls: `tab_open ${JSON.stringify({ target: page(profile) })}`,
      execute: ({ signal }) => recorded.execute(signal),
    });
  return { f, agentWork, told, url, agent, call, ok, direct, ...recorded };
}

/** Saves a change to the agent's access (null: Disconnect) and carries nothing of it out. */
async function save(
  storeFixture: Fixture,
  s: Pick<Awaited<ReturnType<typeof setUp>>, "f" | "agent">,
  change: Pick<Parameters<AgentConnectionStore["update"]>[1], "grant" | "accessMode"> | null,
) {
  const connections = new AgentConnectionStore(storeFixture.database);
  if (!change) return connections.revoke(s.f.userId, s.agent.id);
  const { grantRevision } = await storeFixture.database
    .selectFrom("agentConnections")
    .select("grantRevision")
    .where("id", "=", s.agent.id)
    .executeTakeFirstOrThrow();
  return connections.update(s.f.userId, {
    connectionId: s.agent.id,
    expectedRevision: grantRevision,
    ...change,
  });
}

describeStore("a connected agent's direct work", (it) => {
  it("returns a link to the pending question without holding the first call", async ({
    storeFixture,
  }) => {
    let address = "";
    const s = await setUp(storeFixture, "question-link", {
      accessMode: "approval-required",
      holdMs: 25000,
      linkOrigin: () => address,
    });
    address = s.url.href + "?private=discard";
    const start = Date.now();
    const result = await s.ok("browser_use", script);
    expect(Date.now() - start).toBeLessThan(5000);
    expect(result.status).toBe("pending");
    expect(result.next).toContain(
      `Tell the person Opensteer is waiting for their OK at ${s.url.origin}/?ask=${result.requestId}.`,
    );
    expect(result.next).not.toContain("private");
    expect((await storeFixture.store.requests.get(result.requestId as RequestId))?.status).toBe(
      "pending",
    );
  });
  it("creates one browser even when the person retries a token", async ({ storeFixture }) => {
    const { userId } = await storeFixture.startRunFixture("token-browser");
    const homeRunnerId = await storeFixture.enrollBrowserRunner(userId, "Computer");
    const connections = new AgentConnectionStore(storeFixture.database);
    const input = {
      userId,
      connectionId: createId("agentConnection"),
      label: "Helper",
      grant: { scope: "selected" as const, tasks: false, resources: [] },
      accessMode: "approval-required" as const,
      newBrowser: { homeRunnerId },
      tokenHash: "a".repeat(64),
    };
    const first = await connections.createToken(input);
    expect(first.connection.grant).toMatchObject({ resources: [{ kind: "browser-profile" }] });
    expect(await connections.createToken(input)).toMatchObject({
      created: false,
      connection: first.connection,
    });
  });
  it("only skips review in the empty browser made at consent for this connection", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const s = await setUp(storeFixture, "own-browser", {
      accessMode: "approval-required",
      profiles: async () =>
        (
          await database
            .selectFrom("browserProfiles")
            .select(["id", "name", "homeRunnerId"])
            .execute()
        ).map((p) => ({
          id: p.id,
          name: p.name,
          home: { runnerId: p.homeRunnerId!, name: "Computer" },
        })),
    });
    const input = { userId: s.f.userId, accessMode: "approval-required" as const, grant: granted };
    const homeRunnerId = await storeFixture.enrollBrowserRunner(s.f.userId, "Computer");
    const owner = await connection(store, s.url, { ...input, newBrowser: { homeRunnerId } });
    const own = await database
      .selectFrom("browserProfiles")
      .select(["id", "name"])
      .where("madeForConnectionId", "=", owner.id)
      .executeTakeFirstOrThrow();
    expect(own.name).toBe("Test agent’s browser");
    const opening = (profileId: BrowserProfileId) =>
      admitCommand(database, {
        ownerUserId: s.f.userId,
        subject: { kind: "connection", agentConnectionId: owner.id },
        command: {
          type: "tab.open",
          idempotencyKey: randomUUID(),
          target: { kind: "page", profileId, url: "about:blank" },
        },
      });
    expect(
      await admitCommand(database, {
        ownerUserId: s.f.userId,
        subject: { kind: "connection", agentConnectionId: owner.id },
        command: {
          type: "connection.update",
          connectionId: owner.id,
          expectedRevision: 1,
          grant: granted,
          newBrowser: { homeRunnerId },
          idempotencyKey: randomUUID(),
        },
      }),
    ).toMatchObject({ answer: "not_found" });
    expect(await opening(own.id)).toMatchObject({ answer: "now" });
    expect(await opening(profile)).toMatchObject({ answer: "ask" });
    await database
      .updateTable("browserProfiles")
      .set({ name: own.name })
      .where("id", "=", profile)
      .execute();
    expect(await s.ok("browser_use", script, owner.client)).toMatchObject({
      status: "pending",
      next: expect.stringContaining("waiting for their OK in Opensteer."),
    });
    const args = { ...script, profileId: own.id };
    expect(await s.ok("browser_use", args, owner.client)).toMatchObject({ status: "completed" });
    for (const tool of [
      "saved_login_request",
      "card_request",
      "file_upload",
      "computer_use",
      "plugin_call",
      "opensteer_task_send",
      "opensteer_command",
    ]) {
      const result = await s.agentWork.run({
        ownerUserId: s.f.userId,
        agentConnectionId: owner.id,
        operationKey: `separate-${tool}`,
        tool: tool as DirectOperation<unknown>["tool"],
        input: {},
        target: {
          grant: { kind: "browser-profile", profileId: own.id },
          name: own.name,
          device: null,
        },
        effect: "write",
        calls: tool,
        execute: async () => {
          throw new Error("Requires its own review.");
        },
      });
      expect(result.status, tool).toBe("pending");
    }
    expect(
      await admitCommand(database, {
        ownerUserId: s.f.userId,
        subject: { kind: "connection", agentConnectionId: owner.id },
        command: {
          type: "browser.profile.rename",
          idempotencyKey: randomUUID(),
          profileId: own.id,
          name: "Other",
        },
      }),
    ).toMatchObject({ answer: "ask" });
    const shared = {
      ...input,
      grant: {
        scope: "selected" as const,
        tasks: false,
        resources: [{ kind: "browser-profile" as const, profileId: own.id }],
      },
    };
    const otherAgent = await connection(store, s.url, shared);
    const held = await s.agentWork.run({
      ownerUserId: s.f.userId,
      agentConnectionId: otherAgent.id,
      operationKey: "connect-review",
      tool: "browser_connect",
      input: {},
      target: {
        grant: { kind: "browser-profile", profileId: own.id },
        name: own.name,
        device: null,
      },
      effect: "write",
      calls: "Connect",
      execute: async () => {
        throw new Error("Needs review");
      },
    });
    if (held.status !== "pending" || !held.requestId) throw new Error("Expected a question");
    expect(await store.requests.get(held.requestId)).toMatchObject({
      agentOperation: { browserConnection: true },
      presentation: {
        fields: [{ choices: [{ label: "Allow for 10 minutes" }, { value: "deny" }] }],
      },
    });

    expect(await s.ok("browser_use", args, otherAgent.client)).toMatchObject({ status: "pending" });
    putCompanyInForce(database, { limits: { access: "approval-required" } });
    expect(await opening(own.id)).toMatchObject({ answer: "ask" });
    expect(
      await s.ok("browser_use", { ...args, operationKey: "company" }, owner.client),
    ).toMatchObject({ status: "pending" });
    putCompanyInForce(database, null);
    await s.agentWork.stop({ ownerUserId: s.f.userId, connectionId: owner.id });
    expect(
      (await s.call("browser_use", { ...args, operationKey: "stopped" }, owner.client)).isError,
    ).toBe(true);
    await owner.revoke();
    const again = await connection(store, s.url, shared);
    expect(await s.ok("browser_use", args, again.client)).toMatchObject({ status: "pending" });
  });
  it("lists an agent’s tasks and its plugin’s tasks only while connected", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId, threadId } = await createRunFixture("parent");
    const childTask = await createRunFixture("child");
    const store = new AgentConnectionStore(database);
    const grant = { scope: "everything" } as const;
    const parent = await store.create({
      userId,
      label: "Helper",
      clientName: "Helper",
      accessMode: "full-access",
      resource: "https://example.test/mcp",
      expiresAt: new Date(Date.now() + 60000),
      grant,
    });
    await store.connect(parent.id, { accessHash: "programs" });
    const { pluginId } = await publishTestPlugin(database, {
      ownerId: userId,
      name: "Notes",
      originConnectionId: parent.id,
      publishKey: randomUUID(),
      pages: { sha256: "a".repeat(64), sizeBytes: 12 },
      pageSource: "pages",
    });
    await store.bindPlugin({
      userId,
      pluginId,
      subject: { kind: "connection", agentConnectionId: parent.id },
      connection: { grant, accessMode: "full-access" },
      widening: "parent-delegation",
    });
    const child = await database
      .selectFrom("agentConnections")
      .select("id")
      .where("parentConnectionId", "=", parent.id)
      .executeTakeFirstOrThrow();
    const tasks = [
      { id: threadId, title: "First", originConnectionId: parent.id },
      { id: childTask.threadId, title: "Second", originConnectionId: child.id },
    ];
    for (const { id, title, originConnectionId } of tasks) {
      await database
        .updateTable("threads")
        .set({ title, originConnectionId, backgroundWork: sql`'{"items":[{"id":"work"}]}'::jsonb` })
        .where("id", "=", id)
        .execute();
    }
    const read = createConnectionRpcHandlers({ store } as never)["connections.list"];
    const list = async () => {
      const result = await read({ includeRevoked: true }, {
        session: { id: "session", user: { id: userId, disabledAt: null } },
      } as never);
      if (!result.ok) throw new Error("List unavailable");
      return result.data.connections.find((row) => row.id === parent.id)?.tasks;
    };
    expect(await list()).toEqual(
      tasks.map(({ id, title }) => ({ id, title })).sort((a, b) => a.id.localeCompare(b.id)),
    );
    await store.revoke(userId, parent.id);
    expect(await list()).toEqual([]);
  });

  it("keeps concurrent pages and exact calls private to the owner of this connection", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "operation-pages");
    const { database } = storeFixture;
    const first = createId("tab");
    const second = createId("tab");
    const third = createId("tab");
    for (const [id, title] of [
      [third, "Third page"],
      [first, "First\u202e page"],
      [second, "Second page"],
    ] as const)
      await sql`insert into personal_tabs
        (id, owner_id, kind, computer_id, title, url, profile_id, profile_name, opened_by)
        values (${id}, ${s.f.userId}, 'page', ${s.f.runnerId}, ${title}, 'https://example.test/path?query', ${profile}, 'Work', '"person"'::jsonb)`.execute(
        database,
      );
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    s.runBrowserScript
      .mockImplementationOnce(async ({ workingIn }) => {
        workingIn!(second);
        workingIn!(first);
        entered.resolve();
        await finish.promise;
        return { content: [] };
      })
      .mockImplementationOnce(async ({ workingIn }) => {
        workingIn!(second);
        throw new OperationOutcomeUnknown("The tab closed.", "tab-closed");
      });
    const args = { ...script, operationKey: "first", reason: "Check the date" };
    const pending = s.ok("browser_use", args);
    await entered.promise;
    try {
      await s.call("browser_use", { ...script, operationKey: "second" });
    } finally {
      finish.resolve();
    }
    const result = await pending;
    const operationId = AgentOperationIdSchema.parse(result.operationId);
    for (const receipt of [
      result,
      await s.ok("browser_use", args),
      await s.ok("browser_use", { ...args, operationId }),
    ]) {
      expect(receipt.summary).toEqual({ texts: 0, images: 0 });
    }
    const activity = createConnectionRpcHandlers({
      store: new AgentConnectionStore(database),
    } as never)["connections.activity"];
    const owner = (id = s.f.userId) =>
      ({ session: { user: { id, disabledAt: null } } }) as Parameters<typeof activity>[1];
    const connectionId = s.agent.id;
    const list = await activity({ connectionId }, owner());
    if (!list.ok) throw new Error("Could not read history");
    expect(list.data).not.toHaveProperty("calls");
    expect(list.data.operations.find((row) => row.id === operationId)).toMatchObject({
      page: { tabId: first, title: "First page", site: "example.test" },
      agentReason: args.reason,
      canReadCalls: true,
    });
    expect(list.data.operations.find((row) => row.id !== operationId)).toMatchObject({
      page: { tabId: second, title: "Second page" },
      state: "unknown",
    });
    const input = { connectionId, operationId };
    expect(await activity(input, owner())).toMatchObject({
      ok: true,
      data: { calls: script.code, operations: [] },
    });
    await expect(
      activity({ ...input, connectionId: createId("agentConnection") }, owner()),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(activity(input, owner(createId("user")))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(activity(input, {} as never)).rejects.toMatchObject({ code: "unauthorized" });
    const agent = await listAgentOperations(database, {
      userId: s.f.userId,
      connectionId,
      limit: 50,
    });
    for (const row of agent.operations)
      for (const field of ["page", "calls", "agentReason", "canReadCalls"])
        expect(row).not.toHaveProperty(field);

    const tabs = new TabStore(database);
    await tabs.close(s.f.userId, [first], "close-page", undefined, undefined, {
      connectionId,
      reason: "Finished checking",
    });
    const naming = { name: async () => null };
    const of = { userId: s.f.userId, connectionId };
    expect((await commandActivity(database, naming, of)).entries).toMatchObject([
      {
        type: "tab.close",
        page: { tabId: first, title: "First page", site: "example.test" },
        agentReason: "Finished checking",
      },
    ]);
    await tabs.close(s.f.userId, [second, third], "close-many", undefined, undefined, {
      connectionId,
      reason: "Finished reading",
    });
    const batch = (await commandActivity(database, naming, of)).entries.find(
      (entry) => entry.agentReason === "Finished reading",
    );
    expect(batch?.type).toBe("tab.close");
    expect(batch?.page).toBeUndefined();
    expect(
      (await commandActivity(database, naming, of, { reaches: async () => true })).entries,
    ).toEqual([]);
  });

  it("opens the agent's own work on its first direct call, in no task, and continues it across transports", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const s = await setUp(storeFixture, "work-start");
    // A browser-only agent works on a Home where no native engine is enabled.
    await database.updateTable("harnessInstances").set({ enabled: false }).execute();
    const first = await s.ok("discover", { id: profile });
    expect(first).toMatchObject({ status: "completed", items: [] });
    expect(first).not.toHaveProperty("taskId");
    const work = () =>
      database
        .selectFrom("agentWork")
        .select(["generation", "activeAt"])
        .where("connectionId", "=", s.agent.id)
        .executeTakeFirstOrThrow();
    expect(await work()).toEqual({ generation: 1, activeAt: expect.any(Date) });
    // No task stands in for it.
    expect(
      await database
        .selectFrom("threads")
        .select("id")
        .where("originConnectionId", "=", s.agent.id)
        .execute(),
    ).toEqual([]);
    // A second transport of the same connection continues the same work.
    const second = new Client({ name: "second-transport", version: "1" });
    clients.push(second);
    await second.connect(
      new StreamableHTTPClientTransport(s.url, {
        requestInit: { headers: { Authorization: `Bearer ${s.agent.token}` } },
      }) as unknown as Transport,
      { timeout: 5000 },
    );
    expect(await s.ok("discover", { id: profile }, second)).toMatchObject({ status: "completed" });
    // A taskId an older prompt still sends is ignored.
    expect(
      await s.ok("discover", { id: profile, taskId: createId("thread") }, second),
    ).toMatchObject({ status: "completed" });
    expect((await work()).generation).toBe(1);
    const service = lastService!;
    const caller = await service.options.callers.authenticate(s.agent.token);
    const listed = await service.options.handlers.tab_list!({
      caller,
      input: {},
      operationKey: "retained-whole-tab-read",
    });
    expect(listed).toMatchObject({ status: "completed", tabs: [], groups: [], nextCursor: null });
    expect(listed).not.toHaveProperty("taskId");
  });

  it("guides a connected agent back to a task by name when no screen is open", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "show-closed", {
      grant: { scope: "everything" },
      screens: { screens: () => [], askScreen: vi.fn(), tellOldApps: async () => 0 },
      authorizeShow: async (_actor, tabId) => ({ tabId, title: "Report" }) as Tab,
    });
    const { tools } = await s.agent.client.listTools();
    const description = tools.find(({ name }) => name === "show_to_person")?.description;
    expect(description).toContain("Follow the instructions in next if present.");
    expect(description).not.toContain("Give them the link");
    const show = (target: object, operationKey: string) =>
      s.ok("show_to_person", { target, operationKey });
    const taskId = s.f.threadId;
    expect(await show({ taskId }, "task")).toMatchObject({
      status: "no-screen-open",
      link: expect.stringContaining(`opensteer:${taskId}`),
      next: "Ask them to open Opensteer and choose the task by name. The opensteer: link only works inside Opensteer, not in external chat.",
    });
    const tabId = createId("tab");
    expect(await show({ tabId }, "tab")).toMatchObject({
      status: "no-screen-open",
      link: `[Report](opensteer:tab/${tabId})`,
      next: "They may not have it in view. Put the link in your reply.",
    });
  });

  it("shows the person a tab it may read once, and learns of the screen only what it may read", async ({
    storeFixture,
  }) => {
    const tabId = createId("tab");
    // The person's private tab and requests of others: none of it is this agent's to know.
    const view = {
      revision: "r1",
      taskId: null,
      tabId: createId("tab"),
      visibleIds: [createId("request")],
      waitingRequestIds: [createId("request")],
      focusedId: createId("request"),
      actions: ["back"],
    };
    const nothing = { revision: "r1", taskId: null, tabId: null, actions: [] };
    for (const [key, grant] of [
      ["show-everything", { scope: "everything" }],
      ["show-selected", granted],
    ] as const) {
      const askScreen = vi.fn<RealtimeHub["askScreen"]>(async (_owner, _screen, { target }) =>
        target ? { status: "changed", view: { ...view, tabId } } : { status: "observed", view },
      );
      const screens = {
        screens: () => [{ screenId: "mac", foreground: true, call: false }],
        askScreen,
        tellOldApps: async () => 0,
      };
      const authorizeShow = vi.fn<TabServicePort["authorizeShow"]>(async (_actor, id) => {
        if (id !== tabId)
          throw new OpensteerError({ code: "not_found", message: "Tab not found." });
        return { tabId, title: "Report" } as Tab;
      });
      const s = await setUp(storeFixture, key, {
        grant,
        authorizeShow,
        screens,
        commands: new CommandTools({
          database: storeFixture.database as never,
          registry: {} as never,
          administration: {} as never,
          requests: () => undefined,
          secretDigestKey: Buffer.alloc(32),
          screens: new ScreenTools({
            database: storeFixture.database as never,
            store: storeFixture.store,
            realtime: screens,
            tabs: { authorizeShow },
          }),
        }),
      });
      const input = { target: { tabId }, operationKey: "show" };
      expect(await s.ok("show_to_person", input)).toMatchObject({
        status: "changed",
        screenId: "mac",
        view: { ...nothing, tabId },
      });
      // It asks as itself: a connected agent has no task or Run.
      expect(askScreen).toHaveBeenCalledExactlyOnceWith(
        s.f.userId,
        "mac",
        { target: { tabId } },
        expect.anything(),
      );
      // Said again under its key, it is not shown again.
      expect(await s.ok("show_to_person", input)).toMatchObject({
        status: "completed",
        summary: { status: "changed" },
      });
      for (const target of [{ tabId: createId("tab") }, { referenceId: createId("request") }]) {
        const operationKey = JSON.stringify(target);
        expect((await s.call("show_to_person", { target, operationKey })).isError).toBe(true);
      }
      expect(askScreen).toHaveBeenCalledOnce();
      const look = await s.call("opensteer_state", { area: "view" });
      if (grant.scope === "everything")
        expect(look.structuredContent).toEqual({
          area: "view",
          view: { screens: [{ screenId: "mac", foreground: true, call: false, ...nothing }] },
        });
      else expect(look.isError).toBe(true);
      expect(JSON.stringify(look)).not.toContain(view.tabId);
    }
  });

  async function lineageClient(storeFixture: Fixture, key: string) {
    const f = await storeFixture.startRunFixture(key);
    const { store, database } = storeFixture;
    const url = await serveMcp(storeFixture, { runScope: fixtureRunScope(f) });
    const agent = await connection(store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    await database
      .updateTable("threads")
      .set({ originConnectionId: agent.id })
      .where("id", "=", f.thread.id)
      .execute();
    await database
      .updateTable("runs")
      .set({
        connectionId: agent.id,
        admittedGrantRevision: 1,
        admittedAccessMode: "full-access",
      })
      .where("id", "=", f.run.id)
      .execute();
    const client = await runClient(url);
    return { f, client, agent };
  }

  // Each handler has to choose its own effect and track its own sends.
  const operations = {
    browser_use: "write",
    browser_connect: "write",
    computer_use: "write",
    computer_apps: "read",
    tab_list: "read",
    plugin_call: "write",
    plugin_execute: "write",
    plugin_resume: "write",
    ask_person: "read",
    show_to_person: "read",
    saved_login_request: "read",
    card_request: "read",
    [signInQuestionTool]: "question",
    [signInCopyTool]: "read",
    [signInChangeTool]: "read",
  } as const satisfies Record<DirectOperation<unknown>["tool"], "read" | "write" | "question">;

  it("covers every published direct tool and each internal operation", () => {
    expect(new Set(Object.keys(operations))).toEqual(
      new Set([
        ...connectionDirectTools,
        "computer_apps",
        "tab_list",
        signInQuestionTool,
        signInCopyTool,
        signInChangeTool,
      ]),
    );
  });

  it.for(Object.keys(operations) as (keyof typeof operations)[])(
    "keeps the receipt for %s through refusal, interruption and reply",
    async (tool, { storeFixture }) => {
      const { database } = storeFixture;
      const effect = operations[tool];
      const tab = visiblePage();
      const sessionId = BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`);
      const program = { namespace: "tools.calendar", code: "await tools.calendar.create({});" };
      const executionId = randomUUID();
      const complete = async () => ({ executionId, status: "completed" });
      let origin: string | undefined;
      const s = await setUp(storeFixture, "receipt-" + tool, {
        grant: { scope: "everything" },
        accessMode: tool === "plugin_resume" ? "approval-required" : "full-access",
        holdMs: tool === "saved_login_request" || tool === "card_request" ? 3000 : 0,
        person: true,
        screens: { screens: () => [], askScreen: vi.fn(), tellOldApps: async () => 0 },
        plugins: (agentWork) =>
          new PluginToolHandlers({
            store: storeFixture.store,
            agentWork: () => agentWork,
            authority: {
              admit: vi.fn(),
              scoped: (_caller: unknown, run: () => Promise<unknown>) => run(),
            },
            service: {
              list: async () => [
                { id: "calendar", name: "Calendar", slug: "calendar", activeVersion: "v1" },
              ],
              resolveTools: async () => [
                {
                  plugin: "calendar",
                  name: "Calendar",
                  tool: "create",
                  version: "v1",
                  readOnly: false,
                },
              ],
            },
            executions: {
              execute: complete,
              agentExecution: async () => ({
                caller: origin,
                originatingConnectionId: connectionId,
                state: "answered",
              }),
              resumeAgentExecution: complete,
            },
          } as unknown as PluginToolHandlers["options"]),
        browserConnect: {
          open: async () => ({ tab }),
          bindBrowserScript: async () => ({
            tabId: tab.tabId,
            sessionId,
            backend: "cdp",
            reloaded: false,
          }),
          issueTicket: async () => ({
            ticket: "test",
            path: "/test",
            expiresAt: Date.now() + 60000,
            connectionExpiresAt: Date.now() + 600000,
            mode: "whole-context",
          }),
        },
      });
      const target = {
        grant: { kind: "browser-profile", profileId: profile },
        name: "Work",
        device: null,
      } as const;
      const ownerUserId = s.f.userId;
      const connectionId = s.agent.id;
      const caller = await lastService!.options.callers.authenticate(s.agent.token);
      const work = await openAgentWork(database, { userId: ownerUserId, connectionId });
      const signIns = (key: string) => {
        s.agentWork.liveWork.operationStarted(work, ownerUserId, {
          id: createId("agentOperation"),
          tool: "browser_connect",
          target,
        });
        return s.agentWork.connectionOpened(work.bindingId, "browser-profile:" + profile, key)!
          .signIns!;
      };
      const row = () =>
        database
          .selectFrom("agentOperations")
          .select(["id", "state", "effect", "requestId"])
          .where("connectionId", "=", connectionId)
          .where("tool", "=", tool)
          .orderBy("createdAt", "desc")
          .executeTakeFirstOrThrow();
      if (tool === "plugin_resume") {
        // Approve the program once. Resuming it after input must keep both its approval and its effect.
        const pending = await s.ok("plugin_execute", program);
        const requestId = RequestIdSchema.parse(pending.requestId);
        await s.agentWork.respond({
          requestId,
          expectedRevision: (await storeFixture.store.requests.revision(requestId))!,
          resolvedBy: ownerUserId,
          response: { kind: "form", answers: { decision: ["allow"] } },
        });
        origin = AgentOperationIdSchema.parse(pending.operationId);
        await s.ok("plugin_execute", { ...program, operationId: origin });
      }
      if (tool === "ask_person") {
        await s.ok(tool, { title: "Pick a day", questions: [{ question: "When?" }] });
        expect(await row()).toMatchObject({ state: "pending", effect });
        return;
      }
      if (tool === signInQuestionTool) {
        // This operation asks before any cookie command can leave. It has no remote executor.
        const session = signIns("question");
        await expect(session.ask()).rejects.toThrow("Opensteer asked the person");
        const question = await row();
        expect(question.state).toBe("pending");
        const request = await database
          .selectFrom("requests")
          .select("revision")
          .where("id", "=", question.requestId!)
          .executeTakeFirstOrThrow();
        await s.agentWork.respond({
          requestId: question.requestId!,
          expectedRevision: request.revision,
          resolvedBy: ownerUserId,
          response: { kind: "form", answers: { decision: ["deny"] } },
        });
        await expect(session.ask()).rejects.toThrow("did not allow");
        expect((await row()).state).toBe("refused");
        return;
      }
      const world =
        tool === "computer_use" || tool === "computer_apps"
          ? await createWorld(database, { ownerUserId, phone: true, connectedWork: true })
          : undefined;
      const repl =
        tool === "browser_use"
          ? new BrowserReplService({
              port: {
                newPage: async () => ({ tabId: tab.tabId, targetId: "target", sessionId }),
                listPages: async () => [],
                openPage: async () => {
                  throw new Error("Unexpected bind");
                },
                command: async () => {
                  throw new Error("Unexpected command");
                },
                subscribe: () => () => {},
              },
            })
          : undefined;
      if (repl)
        s.runBrowserScript.mockImplementation(({ code, signal, recheck }) =>
          repl.execute(tool, code, signal, undefined, recheck),
        );
      const invoke = async (operationKey: string) => {
        if (tool === "browser_use")
          return s.call(tool, { ...script, code: 'await newPage("about:blank")', operationKey });
        if (tool === "browser_connect") return s.call(tool, { profileId: profile, operationKey });
        if (tool === signInCopyTool) return signIns(operationKey).copied();
        if (tool === signInChangeTool) return signIns(operationKey).changed();
        if (tool === "tab_list")
          return lastService!.options.handlers.tab_list!({ caller, input: {}, operationKey });
        if (world) {
          const handlers = new DeviceToolHandlers({
            devices: world.platform.devices,
            access: world.access,
            agentWork: s.agentWork,
          });
          const computerId = DeviceIdSchema.parse(world.phoneId);
          if (tool === "computer_apps")
            return handlers.computer_apps({ caller, operationKey, input: { computerId } });
          return handlers.computer_use({
            caller,
            operationKey,
            input: { computerId, code: "const p=await target; await p.observe(); await p.tap(1)" },
          });
        }
        if (tool === "plugin_execute") return s.call(tool, { ...program, operationKey });
        if (tool === "plugin_resume") return s.call(tool, { executionId, operationKey });
        if (tool === "plugin_call")
          return s.call(tool, {
            calls: [{ path: "tools.calendar.create", input: {} }],
            operationKey,
          });
        if (tool === "show_to_person")
          return s.call(tool, { target: { taskId: s.f.threadId }, operationKey });
        if (
          caller.kind !== "connection" ||
          (tool !== "saved_login_request" && tool !== "card_request")
        )
          throw new Error("Missing handler for " + tool);
        const person = new AgentPersonTools({
          agentWork: s.agentWork,
          store: storeFixture.store,
          tabs: {
            connectionTab: async () => ({
              kind: "page",
              generation: 1,
              profileId: profile,
              openedBy: "person",
            }),
          },
          browser: {
            signInTarget: async () => ({
              deploymentId: s.f.deploymentId,
              sessionId,
              live: true,
              signIn: true,
              stateImport: false,
              computer: null,
              profileId: profile,
              profileName: "Work",
              tabGeneration: 1,
              tabUrl: "https://example.test/",
            }),
          },
          logins: {
            useAgentCredential: async ({ site }) => ({ status: "declined" as const, site }),
            replayAgentCredential: vi.fn(),
          },
        });
        return person.credentials(
          {
            caller,
            input: { site: "https://example.test", tabId: tab.tabId, reason: "Use the form" },
            operationKey,
          },
          tool === "card_request" ? "card" : "login",
        );
      };
      const run = s.agentWork.run.bind(s.agentWork);
      const observe = vi.spyOn(s.agentWork, "run");
      try {
        await world?.allowPhone("read-write");
        for (const when of ["before", "after", "answered"] as const) {
          const refusal = new OpensteerError({
            code: "conflict",
            message: "The target has changed.",
          });
          let answered = false;
          observe.mockImplementationOnce((operation) =>
            run({
              ...operation,
              execute: async (context) => {
                if (when === "before") throw refusal;
                const answer = await operation.execute(context);
                answered = true;
                if (when === "after") {
                  // Only the handlers themselves can establish that a step was submitted.
                  if (
                    tool === "browser_use" ||
                    tool === "browser_connect" ||
                    tool === "computer_use"
                  )
                    throw refusal;
                  throw new Error("Connection reset");
                }
                return answer;
              },
            }),
          );
          await invoke(when).catch((error: unknown) => {
            if (!(error instanceof AgentOperationFailure)) throw error;
          });
          expect(answered, when).toBe(when !== "before");
          const state =
            when === "answered"
              ? "completed"
              : when === "after" && effect === "write"
                ? "unknown"
                : "failed";
          const stored = await row();
          expect(stored, when).toMatchObject({ effect, state });
          const observed = observe.mock.results.at(-1)!;
          if (observed.type !== "return") throw new Error("No operation receipt");
          const reply = await observed.value.catch((error: unknown) => {
            if (!(error instanceof AgentOperationFailure)) throw error;
            if (when === "before") expect(error.cause).toBe(refusal);
            return error.receipt;
          });
          expect(reply, when).toMatchObject({ operationId: stored.id, status: state });
        }
      } finally {
        observe.mockRestore();
        await repl?.close();
        await world?.close();
      }
    },
  );

  function visiblePage(): Tab {
    const now = new Date().toISOString();
    return {
      tabId: createId("tab"),
      kind: "page",
      title: "Work",
      state: "open",
      openedBy: "person",
      groupId: null,
      usedBy: [],
      createdAt: now,
      updatedAt: now,
      computer: { computerId: DeviceIdSchema.parse(createId("runner")), name: "Mac" },
      url: "about:blank",
      profile: { profileId: profile, name: "Work" },
    };
  }

  it("refuses a grant cut at the outer browser gate before the script starts", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "outer-browser-gate");
    const run = s.agentWork.run.bind(s.agentWork);
    vi.spyOn(s.agentWork, "run").mockImplementationOnce((operation) =>
      run({
        ...operation,
        execute: async (context) => {
          await save(storeFixture, s, { accessMode: "approval-required" });
          return operation.execute(context);
        },
      }),
    );
    const reply = await s.call("browser_use", script);
    expect(s.runBrowserScript).not.toHaveBeenCalled();
    expect(reply.structuredContent).toMatchObject({
      operationId: expect.any(String),
      status: "refused",
    });
  });

  for (const step of ["delegate", "cancel"] as const)
    it(`review keeps the committed ${step} receipt when the session retires before the store replies`, async ({
      storeFixture,
    }) => {
      const { f, client, agent } = await lineageClient(storeFixture, "retire-" + step);
      const { store, database } = storeFixture;
      const delegate = () =>
        client.callTool({
          name: "opensteer_task_delegate",
          arguments: { message: "Read the plan" },
        });
      const release = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      let committed = false;
      const retire = async () => {
        committed = true;
        await commands(storeFixture, f.userId).update(agent.id, {
          grant: { scope: "selected", tasks: false, resources: [] },
        });
        await release.promise;
        finished.resolve();
      };
      const create = store.delegateAdmittedThread.bind(store);
      const cancel = store.cancelAssignment.bind(store);
      const first = step === "cancel" ? await delegate() : null;
      if (first) expect(first.isError, JSON.stringify(first.content)).not.toBe(true);
      if (step === "delegate") {
        vi.spyOn(store, "delegateAdmittedThread").mockImplementationOnce(async (input) => {
          const result = await create(input);
          await retire();
          return result;
        });
      } else {
        vi.spyOn(store, "cancelAssignment").mockImplementationOnce(async (input) => {
          const result = await cancel(input);
          await retire();
          return result;
        });
      }
      try {
        const result = first
          ? await client.callTool({
              name: "opensteer_delegation_cancel",
              arguments: {
                delegationId: (first.structuredContent as { delegationId: string }).delegationId,
              },
            })
          : await delegate();
        expect(committed, JSON.stringify(result.content)).toBe(true);
        expect(
          await database
            .selectFrom("delegations")
            .select("id")
            .where("parentThreadId", "=", f.thread.id)
            .execute(),
        ).toHaveLength(1);
        if (step === "cancel")
          expect(
            await database
              .selectFrom("commands")
              .select("status")
              .where("type", "=", "assignment.cancel")
              .where("runId", "=", f.run.id)
              .execute(),
          ).toEqual([{ status: "succeeded" }]);
        const receipt = result.structuredContent as { status?: string; error?: { code: string } };
        expect(["done", "unknown", "outcome_unknown"], JSON.stringify(receipt)).toContain(
          receipt.status ?? receipt.error?.code,
        );
      } finally {
        release.resolve();
        if (committed) await finished.promise;
      }
    });

  it("review refuses both edits when the rename transaction rejected the first one", async ({
    storeFixture,
  }) => {
    const { f, client, agent } = await lineageClient(storeFixture, "rename-not-started");
    const { store } = storeFixture;
    const service = lastService!;
    const rename = store.renameThread.bind(store);
    const attempted = vi.spyOn(store, "renameThread").mockImplementationOnce(async (input) => {
      await save(
        storeFixture,
        { f, agent },
        { grant: { scope: "selected", tasks: false, resources: [] } },
      );
      // The transaction sees the new grant. The session retires before the refusal is delivered.
      const present = service.presentationContext.bind(service);
      vi.spyOn(service, "presentationContext").mockImplementationOnce(async (...args) => {
        await service.closeLineage(agent.id, 2);
        return present(...args);
      });
      return rename(input);
    });
    const done = vi.spyOn(store, "setThreadDone");
    const result = await client.callTool({
      name: "opensteer_task_update",
      arguments: { title: "Unwritten", done: true },
    });
    expect(attempted).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    expect(await store.readTask(f.thread.id, f.userId)).toMatchObject({
      title: f.thread.title,
      doneAt: null,
    });
    expect(result.structuredContent).toMatchObject({
      error: { code: expect.stringMatching(/^(access_changed|not_found)$/u) },
    });
  });

  it("review refuses a browser script stopped at its first recheck before sending", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "before-first-browser-send");
    const unsent = vi.fn(async (): Promise<never> => {
      throw new Error("No browser command should leave Home");
    });
    const repl = new BrowserReplService({
      port: {
        listPages: unsent,
        openPage: unsent,
        newPage: unsent,
        command: unsent,
        subscribe: () => () => {},
      },
    });
    s.runBrowserScript.mockImplementationOnce(async ({ code, signal, recheck }) => {
      await save(storeFixture, s, { accessMode: "approval-required" });
      return repl.execute("first-recheck", code, signal, undefined, recheck);
    });
    try {
      const reply = await s.call("browser_use", {
        ...script,
        code: 'await newPage("about:blank")',
      });
      expect(s.runBrowserScript).toHaveBeenCalledOnce();
      expect(unsent).not.toHaveBeenCalled();
      expect(reply.structuredContent).toMatchObject({ status: "refused" });
    } finally {
      await repl.close();
    }
  });

  it("keeps a browser send unknown when the next recheck refuses", async ({ storeFixture }) => {
    const s = await setUp(storeFixture, "after-first-browser-send");
    const open = vi.fn(async () => {
      await save(storeFixture, s, { accessMode: "approval-required" });
      return { tabId: "tab-1", targetId: "target-1", sessionId: "cdp-1" };
    });
    const repl = new BrowserReplService({
      port: {
        listPages: async () => [],
        newPage: open,
        openPage: open,
        command: async () => "{}",
        subscribe: () => () => {},
      },
    });
    s.runBrowserScript.mockImplementationOnce(({ code, signal, recheck }) =>
      repl.execute("later-recheck", code, signal, undefined, recheck),
    );
    try {
      const reply = await s.call("browser_use", {
        ...script,
        code: 'await newPage("about:blank"); await newPage("about:blank")',
      });
      expect(open).toHaveBeenCalledOnce();
      expect(reply.structuredContent).toMatchObject({ status: "unknown" });
    } finally {
      await repl.close();
    }
  });

  it("review keeps the browser receipt when access ends between opening and binding", async ({
    storeFixture,
  }) => {
    const tabId = createId("tab");
    const opened: TabId[] = [];
    let refused = false;
    const s = await setUp(storeFixture, "browser-bind-after-open", {
      browserConnect: {
        open: async () => {
          opened.push(tabId);
          const timestamp = new Date().toISOString();
          return {
            tab: {
              tabId,
              kind: "page",
              title: "Work",
              computer: { computerId: DeviceIdSchema.parse(createId("runner")), name: "Mac" },
              groupId: null,
              state: "open",
              openedBy: "person",
              usedBy: [],
              createdAt: timestamp,
              updatedAt: timestamp,
              url: "about:blank",
              profile: { profileId: profile, name: "Work" },
            },
          };
        },
        bindBrowserScript: async (actor) => {
          await save(storeFixture, s, {
            grant: { scope: "selected", tasks: false, resources: [] },
          });
          await storeFixture.store
            .admitExecution({
              ownerUserId: actor.authority.ownerId,
              subject: { kind: "binding", bindingId: actor.authority.agentBindingId },
              grantTarget: { kind: "browser-profile", profileId: profile },
            })
            .catch((error: unknown) => {
              refused = error instanceof OpensteerError;
              throw error;
            });
          throw new Error("The binding should no longer be admitted");
        },
        issueTicket: async () => {
          throw new Error("Unexpected ticket");
        },
      },
    });
    const reply = await s.call("browser_connect", { profileId: profile });
    expect(opened).toEqual([tabId]);
    expect(refused).toBe(true);
    const row = await storeFixture.database
      .selectFrom("agentOperations")
      .select(["id", "state"])
      .where("connectionId", "=", s.agent.id)
      .executeTakeFirstOrThrow();
    expect(reply.structuredContent).toMatchObject({ operationId: row.id, status: "unknown" });
  });

  it("review keeps the unknown receipt if the Home loses the settlement write", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "settlement-connection-lost");
    const operationKey = "settlement-lost";
    s.runBrowserScript.mockImplementationOnce(async () => {
      await sql`alter table agent_operations add constraint simulate_lost_write check (state <> 'unknown') not valid`.execute(
        storeFixture.database,
      );
      throw new OperationOutcomeUnknown();
    });
    const reply = await s.call("browser_use", { ...script, operationKey });
    const row = await storeFixture.database
      .selectFrom("agentOperations")
      .select(["id", "state"])
      .where("operationKey", "=", operationKey)
      .executeTakeFirstOrThrow();
    expect(row.state).toBe("handed-off");
    expect(
      (await s.call("browser_use", { ...script, operationKey })).structuredContent,
    ).toMatchObject({ operationId: row.id, status: "unknown" });
    expect(s.runBrowserScript).toHaveBeenCalledOnce();
    expect(reply.structuredContent).toMatchObject({ operationId: row.id, status: "unknown" });
  });

  it("returns guidance instead of reissuing a completed browser connection", async ({
    storeFixture,
  }) => {
    const tabId = createId("tab");
    const sessionId = BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`);
    const issueTicket = vi.fn<BrowserToolPorts["issueTicket"]>(async () => {
      const ticket = randomUUID();
      return {
        ticket,
        expiresAt: Date.now() + 60_000,
        connectionExpiresAt: Date.now() + 600_000,
        path: `/cdp/${ticket}`,
        mode: "whole-context",
      };
    });
    const s = await setUp(storeFixture, "session-browser-connect-repeat", {
      browserConnect: {
        open: async () => {
          const timestamp = new Date().toISOString();
          return {
            tab: {
              tabId,
              kind: "page",
              title: "Work",
              computer: { computerId: DeviceIdSchema.parse(createId("runner")), name: "Mac" },
              groupId: null,
              state: "open",
              openedBy: "person",
              usedBy: [],
              createdAt: timestamp,
              updatedAt: timestamp,
              url: "about:blank",
              profile: { profileId: profile, name: "Work" },
            },
          };
        },
        bindBrowserScript: async () => ({ tabId, sessionId, backend: "cdp", reloaded: false }),
        issueTicket,
      },
    });
    const args = { profileId: profile };
    const first = await s.ok("browser_connect", args);
    expect(first).toMatchObject({ status: "completed", endpoint: expect.any(String) });
    const repeat = await s.ok("browser_connect", { ...args, operationId: first.operationId });
    expect(repeat).toEqual({
      operationId: first.operationId,
      status: "completed",
      summary: { tabId, mode: "whole-context" },
      next: browserConnectCompletedNext,
    });
    expect(issueTicket).toHaveBeenCalledOnce();

    const fresh = await s.ok("browser_connect", args);
    expect(fresh).toMatchObject({ status: "completed", endpoint: expect.any(String) });
    expect(fresh.operationId).not.toBe(first.operationId);
    expect(fresh.endpoint).not.toBe(first.endpoint);
    expect(issueTicket).toHaveBeenCalledTimes(2);
    expect(issueTicket.mock.calls[0]![0].authority.requiresOwnBrowser).toBeUndefined();

    const owner = await connection(storeFixture.store, s.url, {
      userId: s.f.userId,
      accessMode: "approval-required",
      grant: granted,
    });
    const pending = await s.ok("browser_connect", args, owner.client);
    const answer = async (requestId: RequestId, minutes: number) => {
      await s.agentWork.respond({
        requestId,
        expectedRevision: (await storeFixture.store.requests.revision(requestId))!,
        resolvedBy: s.f.userId,
        response: { kind: "form", answers: { decision: ["allow"] } },
      });
      const at = new Date(Date.now() - minutes * 60_000);
      await storeFixture.database
        .updateTable("agentOperations")
        .set({ updatedAt: at })
        .where("requestId", "=", requestId)
        .executeTakeFirstOrThrow();
      return at;
    };
    await answer(pending.requestId as RequestId, 11);
    const resume = () =>
      s.ok("browser_connect", { ...args, operationId: pending.operationId }, owner.client);
    const renewed = await resume();
    expect(renewed.status).toBe("pending");
    expect(renewed.requestId).not.toBe(pending.requestId);
    expect(issueTicket).toHaveBeenCalledTimes(2);
    const yes = await answer(renewed.requestId as RequestId, 7);
    expect((await resume()).status).toBe("completed");
    expect(issueTicket.mock.calls.at(-1)![0].authority.expiresAt).toBe(yes.getTime() + 600_000);
    await storeFixture.database
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: owner.id })
      .where("id", "=", profile)
      .execute();
    expect(await s.ok("browser_connect", args, owner.client)).toMatchObject({
      status: "completed",
    });
    expect(issueTicket.mock.calls.at(-1)![0].authority.requiresOwnBrowser).toBe(true);
  });

  it("closes a pending script before giving a new browser", async ({ storeFixture }) => {
    const s = await setUp(storeFixture, "edit-browser", { accessMode: "approval-required" });
    const pending = await s.ok("browser_use", script);
    expect(pending.status).toBe("pending");
    const homeRunnerId = await storeFixture.enrollBrowserRunner(s.f.userId, "Computer");
    const { connection } = await new AgentConnectionStore(storeFixture.database).update(
      s.f.userId,
      {
        connectionId: s.agent.id,
        expectedRevision: 1,
        grant: granted,
        newBrowser: { homeRunnerId },
      },
    );
    expect(await storeFixture.store.requests.get(pending.requestId as RequestId)).toMatchObject({
      status: "cancelled",
    });
    expect(
      await storeFixture.database
        .selectFrom("browserProfiles")
        .select("id")
        .where("madeForConnectionId", "=", connection.id)
        .execute(),
    ).toHaveLength(1);
  });

  it("shows its owner the agent at work while an approved call runs, and the person's Stop cuts it", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "work-owner-stop", { accessMode: "approval-required" });
    const { database, store } = storeFixture;
    const args = { ...script, reason: "Check the date" };
    const pending = await s.ok("browser_use", args);
    expect(pending.status).toBe("pending");
    const requestId = pending.requestId as RequestId;
    expect(
      (await store.requests.get(requestId))?.agentOperation?.browserConnection,
    ).toBeUndefined();
    // The agent asks for itself: in no task.
    expect(await store.requests.get(requestId)).toMatchObject({
      originatingConnectionId: s.agent.id,
      originatingThreadId: null,
    });
    const work = () =>
      database
        .selectFrom("agentWork")
        .select(["generation", "activeAt"])
        .where("connectionId", "=", s.agent.id)
        .executeTakeFirstOrThrow();
    const revision = await store.requests.revision(requestId);
    if (!revision) throw new Error("Missing Request revision");
    await s.agentWork.respond({
      requestId,
      expectedRevision: revision,
      resolvedBy: s.f.userId,
      response: { kind: "form", answers: { decision: ["allow"] } },
    });
    const held = s.holdNext();
    const running = s.call("browser_use", { ...args, operationId: pending.operationId });
    try {
      await held.started;
      expect(await work()).toEqual({ generation: 1, activeAt: expect.any(Date) });
      const owner = {
        session: {
          id: createId("authSession"),
          user: {
            id: s.f.userId,
            disabledAt: null,
            displayName: "Owner",
            email: "owner@example.test",
            emailVerified: true,
            image: null,
          },
        },
        surface: "canonical",
      } as Parameters<ReturnType<typeof createPersonalReads>["handlers"]["personal.shell.get"]>[1];
      const activity = await createConnectionRpcHandlers({
        store: new AgentConnectionStore(database),
      } as never)["connections.activity"]({ connectionId: s.agent.id }, owner);
      if (!activity.ok) throw new Error("The owner's read failed");
      expect(activity.data.operations).toMatchObject([
        { id: pending.operationId, state: "handed-off" },
      ]);
      // What the Home tells its owner of the running script, as their socket attaches, is what
      // makes the person's app say the agent works: from the live record, not its history.
      const [live] = s.agentWork.liveWork.current(s.f.userId);
      expect(live).toMatchObject({
        connectionId: s.agent.id,
        acting: true,
        operations: [{ id: pending.operationId, tool: "browser_use", agentReason: args.reason }],
      });
      expect(
        connectedAgentsNow({ agentLive: { [s.agent.id]: live! }, waitingRequests: [] }),
      ).toMatchObject([{ connectionId: s.agent.id, state: "working", action: args.reason }]);

      expect(await s.agentWork.stop({ ownerUserId: s.f.userId, connectionId: s.agent.id })).toEqual(
        { stopped: true, stoppedAt: expect.any(Date), connectionIds: [s.agent.id] },
      );
      const cut = await running;
      expect(cut).toMatchObject({
        structuredContent: {
          operationId: pending.operationId,
          status: "unknown",
          error: { code: "stopped_by_person" },
        },
      });
      expect(cut.structuredContent).not.toHaveProperty("taskId");
      expect(await work()).toEqual({ generation: 1, activeAt: null });
      expect(s.agentWork.liveWork.current(s.f.userId)).toEqual([]);
      expect(s.runBrowserScript).toHaveBeenCalledOnce();
    } finally {
      held.release();
      await running.catch(() => undefined);
    }
  });

  it("resumes by operationId without a key and replays the receipt after idle and restart", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-operation-id", {
      accessMode: "approval-required",
    });
    const pending = await s.ok("browser_use", script);
    expect(pending).toMatchObject({
      status: "pending",
      next: expect.stringMatching(/same arguments and this operationId.*up to 25 seconds/u),
    });
    const resume = { ...script, operationId: pending.operationId };
    const foreign = await connection(storeFixture.store, s.url, {
      userId: s.f.userId,
      accessMode: "approval-required",
      grant: granted,
    });
    const wrongArgs = await s.call("browser_use", { ...resume, code: 'print("different")' });
    expect(wrongArgs.isError).toBe(true);
    const wrongCaller = await s.call("browser_use", resume, foreign.client);
    const missing = await s.call(
      "browser_use",
      { ...resume, operationId: createId("agentOperation") },
      foreign.client,
    );
    expect(wrongCaller.isError).toBe(true);
    expect(errorText(wrongCaller)).toBe(errorText(missing));
    const requestId = pending.requestId as RequestId;
    const revision = await storeFixture.store.requests.revision(requestId);
    if (!revision) throw new Error("Missing Request revision");
    await s.agentWork.respond({
      requestId,
      expectedRevision: revision,
      resolvedBy: s.f.userId,
      response: { kind: "form", answers: { decision: ["allow"] } },
    });
    expect(await s.ok("browser_use", resume)).toMatchObject({
      status: "completed",
      operationId: pending.operationId,
    });
    const work = () =>
      storeFixture.database
        .selectFrom("agentWork")
        .select(["generation", "activeAt"])
        .where("connectionId", "=", s.agent.id)
        .executeTakeFirstOrThrow();
    await s.agentWork.endIdle(Date.now() + agentWorkIdleMs + 1);
    expect(await work()).toEqual({ generation: 1, activeAt: null });
    const restarted = new AgentWorkService({ store: storeFixture.store, holdMs: 0 });
    await restarted.start();
    restarted.shutdown();
    // A receipt replays without opening work again.
    expect(await s.ok("browser_use", resume)).toMatchObject({
      status: "completed",
      operationId: pending.operationId,
    });
    expect(s.runBrowserScript).toHaveBeenCalledOnce();
    expect(await work()).toEqual({ generation: 1, activeAt: null });
  });

  it("closes the work a Home restart left open, unless an ask of its own still waits on the person", async ({
    storeFixture,
  }) => {
    const quiet = await setUp(storeFixture, "restart-left-open");
    expect(await quiet.ok("browser_use", script)).toMatchObject({ status: "completed" });
    const asking = await setUp(storeFixture, "restart-left-asking", {
      accessMode: "approval-required",
    });
    expect(await asking.ok("browser_use", script)).toMatchObject({ status: "pending" });
    const work = (connectionId: string) =>
      storeFixture.database
        .selectFrom("agentWork")
        .select(["generation", "activeAt"])
        .where("connectionId", "=", AgentConnectionIdSchema.parse(connectionId))
        .executeTakeFirstOrThrow();
    const open = { generation: 1, activeAt: expect.any(Date) };
    expect(await work(quiet.agent.id)).toEqual(open);
    // The Home restarts at once: nothing in the new process holds what the last one left open.
    const restarted = new AgentWorkService({ store: storeFixture.store, holdMs: 0 });
    await restarted.start();
    // Its quiet sweep's first pass, which `start` sets going.
    await restarted.drain();
    restarted.shutdown();
    expect(await work(quiet.agent.id)).toEqual({ generation: 1, activeAt: null });
    // An ask of its own still waits on the person: its work stays open for the answer.
    expect(await work(asking.agent.id)).toEqual(open);
    // The quiet agent's next call opens its next generation.
    expect(await quiet.ok("browser_use", script)).toMatchObject({ status: "completed" });
    expect(await work(quiet.agent.id)).toEqual({ generation: 2, activeAt: expect.any(Date) });
  });

  it("keeps the grant revision on rename and closes an obsolete Request on a real change", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-revision", { accessMode: "auto" });
    const pending = await s.ok("browser_use", script);
    const requestId = pending.requestId as RequestId;
    const connections = new AgentConnectionStore(storeFixture.database);
    const revision = await storeFixture.database
      .selectFrom("agentConnections")
      .select("grantRevision")
      .where("id", "=", s.agent.id)
      .executeTakeFirstOrThrow();
    const renamed = await connections.update(s.f.userId, {
      connectionId: s.agent.id,
      expectedRevision: revision.grantRevision,
      label: "Renamed agent",
    });
    expect(renamed.connection.grantRevision).toBe(revision.grantRevision);
    expect(await storeFixture.store.requests.get(requestId)).toMatchObject({ status: "pending" });
    const changed = await connections.update(s.f.userId, {
      connectionId: s.agent.id,
      expectedRevision: revision.grantRevision,
      accessMode: "approval-required",
    });
    expect(changed.connection.grantRevision).toBe(revision.grantRevision + 1);
    expect(await storeFixture.store.requests.get(requestId)).toMatchObject({ status: "cancelled" });
    expect(
      await storeFixture.database
        .selectFrom("agentOperations")
        .select(["state", "outcome"])
        .where("requestId", "=", requestId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "refused", outcome: "refused" });
    expect(s.runBrowserScript).not.toHaveBeenCalled();
  });

  it("closes a Request on a lowered access mode and does not revive it on restore", async ({
    storeFixture,
  }) => {
    const { store } = storeFixture;
    const s = await setUp(storeFixture, "work-mode-requests", { accessMode: "auto" });
    const pending = await s.ok("browser_use", script);
    const requestId = pending.requestId as RequestId;
    const connections = new AgentConnectionStore(storeFixture.database);
    const attention = async () =>
      (await store.requests.waitingOnUserPage({ userId: s.f.userId, limit: 100 })).requests.map(
        ({ request }) => request.id,
      );
    const accessMode = async (mode: ThreadAccessMode) => {
      const { grantRevision } = await storeFixture.database
        .selectFrom("agentConnections")
        .select("grantRevision")
        .where("id", "=", s.agent.id)
        .executeTakeFirstOrThrow();
      await connections.update(s.f.userId, {
        connectionId: s.agent.id,
        expectedRevision: grantRevision,
        accessMode: mode,
      });
    };
    const resume = () => s.call("browser_use", { ...script, operationId: pending.operationId });
    expect(await attention()).toContain(requestId);
    await accessMode("approval-required");
    expect(await store.requests.get(requestId)).toMatchObject({ status: "cancelled" });
    expect(await attention()).not.toContain(requestId);
    const refused = await resume();
    expect(refused).toMatchObject({
      isError: true,
      structuredContent: {
        status: "refused",
        operationId: pending.operationId,
        error: { code: "access_changed" },
      },
    });
    await accessMode("auto");
    expect(await resume()).toEqual(refused);
    expect(await attention()).not.toContain(requestId);
    expect(s.runBrowserScript).not.toHaveBeenCalled();
  });

  it("replays a recorded discover receipt for its connection only and rechecks its target", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "discover-replay");
    const service = lastService!;
    const args = { id: profile };
    const identity = { operationKey: "discover-replay" };
    const call = (token: string) => service.callTool(token, "discover", args, identity);
    const initial = await call(s.agent.token);
    expect(initial).toMatchObject({
      status: "completed",
      items: [],
      operationId: expect.any(String),
    });
    const { operationId } = initial as { operationId: string };
    const repeat = await call(s.agent.token);
    expect(repeat).toMatchObject({
      operationId,
      status: "completed",
      replayed: true,
      next: expect.stringContaining("stored receipt"),
    });
    expect(repeat).not.toHaveProperty("items");
    const other = await connection(storeFixture.store, s.url, {
      userId: s.f.userId,
      accessMode: "full-access",
      grant: granted,
    });
    const independent = await call(other.token);
    expect(independent).toMatchObject({ status: "completed", items: [] });
    expect(independent).not.toHaveProperty("operationId", operationId);
    expect(
      await storeFixture.database
        .selectFrom("agentOperations")
        .select("connectionId")
        .where("operationKey", "=", identity.operationKey)
        .execute(),
    ).toEqual(expect.arrayContaining([{ connectionId: s.agent.id }, { connectionId: other.id }]));
    // Still a browser grant, so only the profile's own authority can refuse the repeat.
    await commands(storeFixture, s.f.userId).update(s.agent.id, {
      grant: {
        ...granted,
        resources: [{ kind: "browser-profile", profileId: createId("browserProfile") }],
      },
    });
    const hidden = await service.callToolResult(s.agent.token, "discover", args, identity);
    const missing = await service.callToolResult(
      s.agent.token,
      "discover",
      { id: createId("browserProfile") },
      identity,
    );
    expect(JSON.stringify(hidden)).toBe(JSON.stringify(missing));
    expect(hidden.structuredContent).toEqual({
      error: { code: "not_found", message: hiddenTargetMessage, next: null },
    });
  });

  it("marks a repeated discovery read even if its outcome is still unknown", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "in-flight-discover-replay");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const execute = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      return [];
    });
    const operation = {
      ownerUserId: s.f.userId,
      agentConnectionId: s.agent.id,
      operationKey: "in-flight-discover",
      tool: "tab_list",
      input: {},
      target: null,
      effect: "read",
      calls: "tab_list {}",
      reportReplay: true,
      execute,
    } as const;
    const original = s.agentWork.run(operation);
    await entered.promise;
    try {
      // A process without the in-memory hand-off can give the stored identity and
      // its unknown outcome, but has no result to return.
      const replacement = new AgentWorkService({ store: storeFixture.store, holdMs: 0 });
      const row = await storeFixture.database
        .selectFrom("agentOperations")
        .select("id")
        .where("operationKey", "=", operation.operationKey)
        .executeTakeFirstOrThrow();
      expect(await replacement.run(operation)).toEqual({
        operationId: row.id,
        status: "unknown",
        next: expect.any(String),
        replayed: true,
      });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await original;
    }
  });

  it("checks the current grant before looking up an explicitly named profile", async ({
    storeFixture,
  }) => {
    const profiles = vi.fn(async () => [
      { id: profile, name: "Work", home: null },
      { id: other, name: "Other", home: null },
    ]);
    const s = await setUp(storeFixture, "browser-grant-lookup", { profiles });
    const offered = (await s.agent.client.listTools()).tools
      .map(({ name }) => name)
      .filter((name) => name.startsWith("browser_"))
      .sort();
    expect(offered).toEqual(["browser_connect", "browser_use"]);
    const call = (name: string, profileId: string) =>
      s.call(name, { profileId, ...(name === "browser_use" ? { code: script.code } : {}) });
    for (const name of offered) {
      const hidden = await call(name, other);
      expect(hidden).toEqual(await call(name, createId("browserProfile")));
      expect(hidden.structuredContent).toEqual({
        error: { code: "not_found", message: hiddenTargetMessage, next: null },
      });
    }

    // Keep the client and its old tool list while the person withdraws the last profile.
    await commands(storeFixture, s.f.userId).update(s.agent.id, {
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    const unknown = "opensteer_unknown_fixture_tool";
    const absent = await s.call(unknown, {});
    for (const name of offered) {
      const hidden = await call(name, profile);
      expect(hidden).toEqual(await call(name, createId("browserProfile")));
      expect(hidden.isError).toBe(true);
      expect(JSON.stringify(hidden).replaceAll(name, unknown)).toBe(JSON.stringify(absent));
    }
    expect(profiles).not.toHaveBeenCalled();
    expect(s.runBrowserScript).not.toHaveBeenCalled();
  });

  it("hides a completed operation when narrowing removes its tool", async ({ storeFixture }) => {
    const s = await setUp(storeFixture, "session-unlisted-receipt");
    const completed = await s.ok("browser_use", script);
    expect(completed.status).toBe("completed");
    await commands(storeFixture, s.f.userId).update(s.agent.id, {
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    const client = new Client({ name: "Narrowed agent", version: "1" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(s.url), {
        requestInit: { headers: { authorization: `Bearer ${s.agent.token}` } },
      }) as unknown as Transport,
    );
    expect((await client.listTools()).tools.map(({ name }) => name)).not.toContain("browser_use");
    const missing = await s.call(
      "browser_use",
      {
        ...script,
        operationId: createId("agentOperation"),
      },
      client,
    );
    expect(missing).toMatchObject({ isError: true });
    expect(missing.content).toEqual([
      { type: "text", text: "MCP error -32602: Tool browser_use not found" },
    ]);
    expect(
      await s.call("browser_use", { ...script, operationId: completed.operationId }, client),
    ).toEqual(missing);
    expect(s.runBrowserScript).toHaveBeenCalledOnce();
  });

  it("records a throwing browser script as failed and replays the same error receipt", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-browser-script-failed");
    const repl = new BrowserReplService({
      port: {
        listPages: async () => [],
        openPage: async () => {
          throw new Error("No page was requested");
        },
        newPage: async () => {
          throw new Error("No page was requested");
        },
        command: async () => {
          throw new Error("No command was requested");
        },
        subscribe: () => () => {},
      },
    });
    try {
      s.runBrowserScript.mockImplementation(({ code, signal }) =>
        repl.execute("failure", code, signal),
      );
      const args = {
        ...script,
        code: 'print("prior output"); throw new Error("Browser script failed here")',
      };
      const first = await s.call("browser_use", args);
      const receipt = first.structuredContent as Record<string, unknown>;
      expect(first).toMatchObject({
        isError: true,
        content: [
          { type: "text", text: "prior output" },
          { type: "text", text: "failed: Browser script failed here" },
          { type: "text", text: expect.stringContaining("Receipt:") },
        ],
        structuredContent: {
          operationId: expect.any(String),
          status: "failed",
          profileId: profile,
          next: expect.stringContaining("Earlier steps may have taken effect"),
          error: { message: expect.stringContaining("Browser script failed here") },
        },
      });
      const activity = await listAgentOperations(storeFixture.database, {
        userId: s.f.userId,
        connectionId: s.agent.id,
        limit: 10,
      });
      expect(activity.operations).toContainEqual(
        expect.objectContaining({
          id: receipt.operationId,
          state: "failed",
          outcome: "failed",
        }),
      );
      const replay = await s.call("browser_use", { ...args, operationId: receipt.operationId });
      expect(replay).toMatchObject({ isError: true, structuredContent: receipt });
      expect(s.runBrowserScript).toHaveBeenCalledOnce();
    } finally {
      await repl.close();
    }
  });

  it("asks the person in approval-required, executes an approval exactly once under two resumes, and refuses a denial", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const s = await setUp(storeFixture, "session-approval", { accessMode: "approval-required" });
    const code = "print(`\n# Heading\n**bold** _emphasis_ <tag>\n`)";
    const reviewedScript = { ...script, code, operationKey: "open-1" };
    const pending = await s.ok("browser_use", reviewedScript);
    expect(pending).toMatchObject({ status: "pending", requestId: expect.any(String) });
    expect(s.runBrowserScript).not.toHaveBeenCalled();
    const opened = storeFixture.reactions.find(
      (reaction) =>
        reaction.type === "requestChanged" &&
        reaction.requestId === pending.requestId &&
        reaction.opened,
    );
    if (opened?.type !== "requestChanged")
      throw new Error("No notification transition for the held Request");
    const onLive = vi.fn();
    const onError = vi.fn();
    const notifications = new NotificationDispatcher({
      store: new NotificationStore(database),
      onLive,
      onError,
      onWarning: onError,
      ready: Promise.resolve(),
    });
    notifications.dispatch(opened);
    await notifications.drain();
    expect(onError).not.toHaveBeenCalled();
    expect(onLive).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: s.f.userId,
        view: expect.objectContaining({
          kind: "request-opened",
          requestId: pending.requestId,
          threadId: null,
          body: "Run a script in Work?",
        }),
      }),
    );
    const request = await database
      .selectFrom("requests")
      .select([
        "id",
        "kind",
        "status",
        "originatingConnectionId",
        "originatingThreadId",
        "revision",
        "presentation",
        "agentOperation",
      ])
      .where("id", "=", pending.requestId as never)
      .executeTakeFirstOrThrow();
    expect(request).toMatchObject({
      kind: "person.question",
      status: "pending",
      originatingConnectionId: s.agent.id,
      originatingThreadId: null,
    });
    // The Request carries the operation in its parts, and the agent's activity lists it.
    expect(await storeFixture.store.requests.get(request.id as RequestId)).toMatchObject({
      agentOperation: {
        connectionId: s.agent.id,
        target: { name: "Work" },
        calls: code,
        agentReason: null,
        decisionFieldId: "decision",
      },
    });
    const reads = createConnectionRpcHandlers({
      store: new AgentConnectionStore(database),
    } as never);
    const ownerContext = {
      session: { id: "session", user: { id: s.f.userId, disabledAt: null } },
    } as never;
    expect(
      await reads["connections.activity"]({ connectionId: s.agent.id }, ownerContext),
    ).toMatchObject({
      ok: true,
      data: {
        operations: [
          {
            id: pending.operationId,
            requestId: pending.requestId,
            tool: "browser_use",
            state: "pending",
          },
        ],
      },
    });
    const summary =
      "Work · Mac\n“Test agent” wants to run a script in Work. It can use and copy every sign-in in this browser.";
    expect(request.presentation).toMatchObject({
      title: "Run a script in Work?",
      detailFormat: "plain",
      detail: `${summary}\n\nWhat it will run:\n${code}`,
      fields: [{ choices: [{ label: "Allow once" }, { label: "Don't allow" }] }],
    });
    expect(request.agentOperation).toMatchObject({ summary });
    // A repeat before the answer is still pending, and a different call cannot take its key.
    expect(await s.ok("browser_use", reviewedScript)).toMatchObject({
      status: "pending",
    });
    expect(
      errorText(
        await s.call("browser_use", {
          ...script,
          code: 'print("changed")',
          operationKey: "open-1",
        }),
      ),
    ).toBe("This operationKey already names a different call.");
    await s.agentWork.respond({
      requestId: request.id as RequestId,
      expectedRevision: request.revision,
      resolvedBy: s.f.userId,
      response: { kind: "form", answers: { decision: ["allow"] } },
    });
    // A stale approval never executes a different operation.
    expect(await s.ok("browser_use", { ...script, operationKey: "open-2" })).toMatchObject({
      status: "pending",
    });
    expect(s.runBrowserScript).not.toHaveBeenCalled();
    const held = s.holdNext();
    const resumes = [s.ok("browser_use", reviewedScript), s.ok("browser_use", reviewedScript)];
    await held.started;
    held.release();
    const both = await Promise.all(resumes);
    expect(both.map(({ status }) => status)).toEqual(["completed", "completed"]);
    expect(s.runBrowserScript).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        authority: { agentBindingId: agentWorkBinding(s.agent.id, 1), ownerId: s.f.userId },
        contextKey: profile,
        code,
      }),
    );
    // The person declines the second: resuming it is refused and nothing runs.
    const second = await database
      .selectFrom("agentOperations")
      .innerJoin("requests", "requests.id", "agentOperations.requestId")
      .select(["requests.id", "requests.revision"])
      .where("agentOperations.operationKey", "=", "open-2")
      .executeTakeFirstOrThrow();
    await s.agentWork.respond({
      requestId: second.id as RequestId,
      expectedRevision: second.revision,
      resolvedBy: s.f.userId,
      response: { kind: "form", answers: { decision: ["deny"] } },
    });
    expect(errorText(await s.call("browser_use", { ...script, operationKey: "open-2" }))).toBe(
      "The person did not allow it.",
    );
    expect(s.runBrowserScript).toHaveBeenCalledOnce();
  });

  it("uses a plain fallback for an unmapped operation in the person's request", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-unmapped-copy", {
      accessMode: "approval-required",
    });
    const result = await s.agentWork.run({
      ownerUserId: s.f.userId,
      agentConnectionId: s.agent.id,
      operationKey: "unmapped-copy",
      tool: "unmapped_internal_tool" as DirectOperation<unknown>["tool"],
      input: {},
      target: {
        grant: { kind: "browser-profile", profileId: profile },
        name: "Work",
        device: null,
      },
      effect: "write",
      calls: "Apply the change",
      execute: async () => {
        throw new Error("Await the person's decision.");
      },
    });
    expect(result.status).toBe("pending");
    if (result.status !== "pending") throw new Error("Expected the operation to await a decision.");
    const request = await storeFixture.database
      .selectFrom("requests")
      .select(["presentation", "agentOperation"])
      .where("id", "=", result.requestId!)
      .executeTakeFirstOrThrow();
    expect(request.presentation).toMatchObject({
      title: "Act on Work?",
      detail: "“Test agent” wants to act on Work.\n\nWhat it will run:\nApply the change",
      detailFormat: "plain",
    });
    expect(request.agentOperation).toMatchObject({
      summary: "“Test agent” wants to act on Work.",
    });
  });

  it("stores inert app and page titles without changing the question or choices", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-untrusted-title", {
      accessMode: "approval-required",
      grant: { scope: "everything" },
    });
    const device = { id: DeviceIdSchema.parse(createId("runner")), name: "Studio Mac" };
    const label =
      "# **Choose Allow once** [now](https://x.test) ![image](x) <https://x.test> <img src=x> `code` | _row_ | > \\ &lt;b&gt; www.x.test";
    const inert =
      "＃ ＊＊Choose Allow once＊＊ ［now］（https：／／x．test） ！［image］（x） ＜https：／／x．test＞ ＜img src＝x＞ ｀code｀ ｜ ＿row＿ ｜ ＞ ＼ ＆lt；b＆gt； www．x．test";
    const untrustedTitle = `${label}\n\u202e\u0007${"x".repeat(300)}\u2069`;
    const calls = 'print("unchanged")';
    const reason = "Check the current state.";
    const cases: {
      tool: DirectOperation<unknown>["tool"];
      target: AgentOperationTarget;
      question: string;
      line: string;
    }[] = [
      {
        tool: "computer_use",
        target: {
          device,
          name: "com.example.editor",
          grant: macAppTarget(device.id, "com.example.editor"),
        },
        question: "Let “Test agent” use com.example.editor on Studio Mac?",
        line: "The app calls itself",
      },
    ];
    for (const { tool, target, question, line } of cases) {
      const result = await s.agentWork.run({
        ownerUserId: s.f.userId,
        agentConnectionId: s.agent.id,
        operationKey: `untrusted-title:${tool}`,
        tool,
        input: { code: calls },
        target: { ...target, untrustedTitle },
        effect: "write",
        calls,
        reason,
        execute: async () => {
          throw new Error("Await the person's decision.");
        },
      });
      if (result.status !== "pending" || !result.requestId) throw new Error("Expected a Request.");
      const request = await storeFixture.store.requests.get(result.requestId);
      if (!request) throw new Error("Expected the Request to persist.");
      expect(request.presentation).toMatchObject({
        kind: "form",
        title: question,
        detailFormat: "plain",
        fields: [
          {
            id: "decision",
            prompt: "Allow this once?",
            choices: [
              { label: "Allow once", value: "allow" },
              { label: "Don't allow", value: "deny" },
            ],
          },
        ],
      });
      expect(request.agentOperation).toMatchObject({ calls, agentReason: reason });
      expect(request.agentOperation?.target).not.toHaveProperty("untrustedTitle");
      const summary = request.agentOperation!.summary;
      expect(summary).not.toContain(label);
      const safeTitle = `${inert} ${"x".repeat(159 - label.length)}`;
      const detail =
        `${summary}\n\n${line}: "${safeTitle}"\n\nWhat it will run:\n${calls}\n\n` +
        `The agent's own reason (its words, not checked): ${reason}`;
      expect(request.presentation.detail).toBe(detail);
      const { revision } = await storeFixture.database
        .selectFrom("requests")
        .select("revision")
        .where("id", "=", request.id)
        .executeTakeFirstOrThrow();
      await s.agentWork.respond({
        requestId: request.id,
        expectedRevision: revision,
        resolvedBy: s.f.userId,
        response: { kind: "form", answers: { decision: ["deny"] } },
      });
      // Asked in no task: the person reads it from the Request itself, as it was stored.
      expect(await storeFixture.store.requests.get(request.id)).toMatchObject({
        status: "declined",
        presentation: { detail, detailFormat: "plain" },
      });
    }
  });

  it("needs a fresh review when the grant changed between approval and resume, and refuses an ungranted profile", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const s = await setUp(storeFixture, "session-regrant", { accessMode: "approval-required" });
    const refusal = await s.call("browser_use", {
      ...script,
      profileId: other,
      operationKey: "elsewhere",
    });
    expect(errorText(refusal)).toBe(hiddenTargetMessage);
    expect(JSON.stringify(refusal)).not.toContain(other);
    await expect(
      s.agentWork.run({
        ownerUserId: s.f.userId,
        agentConnectionId: s.agent.id,
        operationKey: "resolved-target",
        tool: legacyOpen,
        input: { target: page(other) },
        target: {
          grant: { kind: "browser-profile", profileId: other },
          name: "Hidden profile",
          device: null,
        },
        effect: "write",
        calls: "Open a tab",
        execute: async () => {
          throw new Error("An unshared target must not execute.");
        },
      }),
    ).rejects.toMatchObject({
      code: "not_found",
      message: "That item is unavailable.",
      next: undefined,
    });
    const pending = await s.ok("browser_use", { ...script, operationKey: "regrant" });
    const request = await database
      .selectFrom("requests")
      .select(["id", "revision"])
      .where("id", "=", pending.requestId as never)
      .executeTakeFirstOrThrow();
    await s.agentWork.respond({
      requestId: request.id as RequestId,
      expectedRevision: request.revision,
      resolvedBy: s.f.userId,
      response: { kind: "form", answers: { decision: ["allow"] } },
    });
    await new AgentConnectionStore(database).update(s.f.userId, {
      connectionId: s.agent.id,
      expectedRevision: 1,
      grant: {
        ...granted,
        resources: [...granted.resources, { kind: "browser-profile", profileId: other }],
      },
    });
    const resumed = await s.ok("browser_use", { ...script, operationKey: "regrant" });
    expect(resumed).toMatchObject({ status: "pending" });
    expect(resumed.requestId).not.toBe(request.id);
    expect(s.runBrowserScript).not.toHaveBeenCalled();
  });

  it("requires a new approval for a replacement target generation, then executes it once", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-target-generation", {
      accessMode: "approval-required",
    });
    const executed = vi.fn(async () => ({}));
    const run = (targetGeneration: string) =>
      s.agentWork.run({
        ownerUserId: s.f.userId,
        agentConnectionId: s.agent.id,
        operationKey: "replaced-target",
        tool: legacyOpen,
        input: { target: page(profile) },
        target: {
          grant: { kind: "browser-profile", profileId: profile },
          name: "Work",
          device: null,
        },
        targetGeneration,
        effect: "write",
        calls: "Open a tab in Work",
        execute: executed,
      });
    const approve = async (requestId: RequestId) => {
      const request = await storeFixture.database
        .selectFrom("requests")
        .select("revision")
        .where("id", "=", requestId)
        .executeTakeFirstOrThrow();
      await s.agentWork.respond({
        requestId,
        expectedRevision: request.revision,
        resolvedBy: s.f.userId,
        response: { kind: "form", answers: { decision: ["allow"] } },
      });
    };
    const first = await run("first");
    if (first.status !== "pending" || !first.requestId)
      throw new Error("Expected the first approval");
    await approve(first.requestId);
    const second = await run("replacement");
    if (second.status !== "pending" || !second.requestId)
      throw new Error("Expected a fresh approval");
    expect(second.requestId).not.toBe(first.requestId);
    expect(executed).not.toHaveBeenCalled();
    await expect(approve(first.requestId)).rejects.toThrow();
    expect(await storeFixture.store.requests.get(second.requestId)).toMatchObject({
      status: "pending",
    });
    await approve(second.requestId);
    await expect(run("replacement")).resolves.toMatchObject({ status: "completed" });
    expect(executed).toHaveBeenCalledOnce();
  });

  it("closes quiet work at the idle threshold, but keeps work with a live Request open until it expires", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const quiet = await setUp(storeFixture, "work-idle");
    await quiet.direct("quiet-work");
    const asking = await connection(store, quiet.url, {
      userId: quiet.f.userId,
      accessMode: "approval-required",
      grant: granted,
    });
    const pending = await quiet.call(
      "browser_use",
      {
        ...script,
        operationKey: "idle-request",
      },
      asking.client,
    );
    expect(pending.structuredContent).toMatchObject({ status: "pending" });
    const { requestId } = pending.structuredContent as { requestId: RequestId };
    const works = () =>
      database
        .selectFrom("agentWork")
        .select(["connectionId", "generation"])
        .select((eb) => eb("activeAt", "is not", null).as("open"))
        .where("connectionId", "in", [quiet.agent.id, asking.id])
        .execute();
    const lastActiveAt = new Date();
    await database
      .updateTable("agentWork")
      .set({ activeAt: lastActiveAt })
      .where("connectionId", "in", [quiet.agent.id, asking.id])
      .execute();
    await database
      .updateTable("requests")
      .set({ createdAt: lastActiveAt })
      .where("id", "=", requestId)
      .execute();
    await quiet.agentWork.endIdle(lastActiveAt.getTime() + agentWorkIdleMs - 1);
    expect((await works()).map(({ open }) => open)).toEqual([true, true]);
    await quiet.agentWork.endIdle(lastActiveAt.getTime() + agentWorkIdleMs + 1);
    expect(await works()).toEqual(
      expect.arrayContaining([
        { connectionId: quiet.agent.id, generation: 1, open: false },
        { connectionId: asking.id, generation: 1, open: true },
      ]),
    );
    expect(await store.requests.get(requestId)).toMatchObject({ status: "pending" });
    await database
      .updateTable("agentWork")
      .set({ activeAt: new Date(lastActiveAt.getTime() + agentOperationRequestLifetimeMs) })
      .where("connectionId", "=", asking.id)
      .execute();
    await quiet.agentWork.endIdle(lastActiveAt.getTime() + agentOperationRequestLifetimeMs + 1);
    expect(await store.requests.get(requestId)).toMatchObject({
      status: "cancelled",
      agentOperation: { expired: true },
    });
    expect(
      await database
        .selectFrom("requestContinuations")
        .select("requestId")
        .where("requestId", "=", requestId)
        .execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["state", "outcome"])
        .where("requestId", "=", requestId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "refused", outcome: "refused" });
    expect((await works()).find(({ connectionId }) => connectionId === asking.id)).toMatchObject({
      open: true,
    });
    await quiet.agentWork.endIdle(
      lastActiveAt.getTime() + agentOperationRequestLifetimeMs + agentWorkIdleMs + 1,
    );
    expect((await works()).find(({ connectionId }) => connectionId === asking.id)).toMatchObject({
      open: false,
    });
    // Its next call opens its next generation.
    await quiet.direct("after-quiet");
    expect((await works()).find(({ connectionId }) => connectionId === quiet.agent.id)).toEqual({
      connectionId: quiet.agent.id,
      generation: 2,
      open: true,
    });
  });

  it("counts its idle limit from when its work ended, and tells its owner exactly while it runs", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const s = await setUp(storeFixture, "work-idle-from-settle");
    const lastActive = async () =>
      await database
        .selectFrom("agentWork")
        .select(["activeAt"])
        .where("connectionId", "=", s.agent.id)
        .executeTakeFirstOrThrow();
    const live = () => s.agentWork.liveWork.current(s.f.userId);
    const held = s.holdNext();
    const running = s.direct("long-work");
    await held.started;
    expect(live()).toMatchObject([
      { acting: true, operations: [{ tool: "tab_open", target: { name: "Work" } }] },
    ]);
    // The call started long ago (an approval that came late, or work that ran long).
    const started = new Date(Date.now() - 2 * agentWorkIdleMs);
    await database
      .updateTable("agentWork")
      .set({ activeAt: started })
      .where("connectionId", "=", s.agent.id)
      .execute();
    await s.agentWork.endIdle();
    expect((await lastActive()).activeAt).not.toBeNull();
    held.release();
    await running;
    // Its end is its last activity: the work is not quiet past its limit the moment it ends.
    const settled = (await lastActive()).activeAt!;
    expect(settled.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(live()).toMatchObject([{ acting: true, operations: [], lastTarget: { name: "Work" } }]);
    await s.agentWork.endIdle();
    expect((await lastActive()).activeAt).not.toBeNull();
    // Past the limit from its last work, as the database recorded it and as this process saw it
    // (the operation's end, a moment after the commit).
    const seen = s.agentWork.liveWork.lastActivity(s.agent.id)!;
    expect(seen).toBeGreaterThanOrEqual(settled.getTime());
    await s.agentWork.endIdle(seen + agentWorkIdleMs + 1);
    expect(await lastActive()).toEqual({ activeAt: null });
    // Its close is told, and it is no longer at work.
    expect(live()).toEqual([]);
    expect(s.told.at(-1)).toMatchObject({ connectionId: s.agent.id, place: null, acting: false });
  });

  it("keeps work holding a raw browser connection open past its idle limit, until it closes", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const s = await setUp(storeFixture, "work-idle-connection");
    await s.direct("connect-work");
    const binding = agentWorkBinding(s.agent.id, 1);
    const status = async () =>
      await database
        .selectFrom("agentWork")
        .select(["activeAt"])
        .where("connectionId", "=", s.agent.id)
        .executeTakeFirstOrThrow();
    const { release } = s.agentWork.connectionOpened(binding, null, "session")!;
    expect(s.agentWork.liveWork.current(s.f.userId)).toMatchObject([
      { acting: true, connections: 1 },
    ]);
    const quietSince = new Date(Date.now() - 2 * agentWorkIdleMs);
    await database
      .updateTable("agentWork")
      .set({ activeAt: quietSince })
      .where("connectionId", "=", s.agent.id)
      .execute();
    // Past every limit the database and this process know of, the held connection alone keeps it.
    await s.agentWork.endIdle(Date.now() + 2 * agentWorkIdleMs);
    expect((await status()).activeAt).not.toBeNull();
    // The connection ends: the work went on until now. A sweep before the database hears of
    // that still keeps it, from what this process saw.
    release();
    await s.agentWork.endIdle();
    expect((await status()).activeAt).not.toBeNull();
    await vi.waitFor(async () =>
      expect((await status()).activeAt!.getTime()).toBeGreaterThan(quietSince.getTime()),
    );
    expect(s.agentWork.liveWork.current(s.f.userId)).toMatchObject([
      { acting: true, connections: 0 },
    ]);
    // Nothing holds it now: past its limit, it closes.
    await s.agentWork.endIdle(Date.now() + agentWorkIdleMs + 1_000);
    expect(await status()).toEqual({ activeAt: null });
  });

  it("answers a repeat that read the operation running with the outcome it completed with", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-repeat-after-completion");
    const { database } = storeFixture;
    const held = s.holdNext();
    const first = s.direct("repeat-after-completion");
    await held.started;
    // The repeat reads the operation while it runs, then waits in its admission (which reads the
    // deployment) while the first finishes, settles completed, and lets go of its executor.
    const blocking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const lock = database.transaction().execute(async (tx) => {
      await sql`lock table deployments in access exclusive mode`.execute(tx);
      blocking.resolve();
      await release.promise;
    });
    await blocking.promise;
    const repeat = s.direct("repeat-after-completion");
    await vi.waitFor(
      async () => {
        const { rows } = await sql<{ readonly waiting: number }>`
          select count(*)::integer as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`.execute(database);
        expect(rows[0]?.waiting).toBeGreaterThan(0);
      },
      { timeout: 10_000 },
    );
    held.release();
    const completed = await first;
    expect(completed).toMatchObject({ status: "completed" });
    release.resolve();
    await lock;
    // The operation completed: the repeat says so, never unknown (rule 4).
    expect(await repeat).toMatchObject({
      status: "completed",
      operationId: completed.operationId,
    });
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["state", "outcome"])
        .where("operationKey", "=", "repeat-after-completion")
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "completed", outcome: "completed" });
  });

  it("returns the unknown receipt with the person's Stop refusal, and the same cause after Resume", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "work-stop-receipt");
    const held = s.holdNext();
    const running = s.call("browser_use", { ...script, operationKey: "stop-effect" });
    try {
      await held.started;
      const { database } = storeFixture;
      const receipt = await database
        .selectFrom("agentOperations")
        .select("id")
        .where("operationKey", "=", "stop-effect")
        .executeTakeFirstOrThrow();
      await s.agentWork.stop({ ownerUserId: s.f.userId, connectionId: s.agent.id });
      expect(await running).toMatchObject({
        isError: true,
        structuredContent: {
          operationId: receipt.id,
          status: "unknown",
          error: {
            code: "stopped_by_person",
            message: "The person stopped this work.",
            next: "Part of it may have happened. Check the current state before doing anything else.",
          },
        },
      });
      expect(
        await database
          .selectFrom("agentOperations")
          .select(["state", "outcome", "ending"])
          .where("id", "=", receipt.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "unknown", outcome: "unknown", ending: "stopped" });
      // The person's activity says their Stop ended it, never that contact was lost.
      const [listed] = (
        await listAgentOperations(database, {
          userId: s.f.userId,
          connectionId: s.agent.id,
          limit: 1,
        })
      ).operations;
      expect(listed).toMatchObject({ id: receipt.id, outcome: "unknown", ending: "stopped" });
      expect(operationRow(listed!).detail).toBe("Stopped");
      // While it stays stopped, even a repeat is refused, with the store's words.
      expect(await s.call("browser_use", { ...script, operationKey: "stop-effect" })).toMatchObject(
        {
          isError: true,
          structuredContent: { error: { code: "stopped_by_person", message: agentStoppedMessage } },
        },
      );
      // Resumed, a repeat of the same call reads the same cause as its live answer did.
      await s.agentWork.resume({ ownerUserId: s.f.userId, connectionId: s.agent.id });
      const again = await s.call("browser_use", { ...script, operationKey: "stop-effect" });
      expect(again.structuredContent).toMatchObject({
        operationId: receipt.id,
        status: "unknown",
        next: "The person stopped this work. Part of it may have happened. Check the current state before doing anything else.",
      });
    } finally {
      held.release();
      await running.catch(() => undefined);
    }
  });

  for (const ending of ["stopped", "disconnected", "contact-lost"] as const)
    it(`keeps script-authored diagnostics only for technical loss (${ending})`, async ({
      storeFixture,
    }) => {
      const { database } = storeFixture;
      const reads = createConnectionRpcHandlers({
        store: new AgentConnectionStore(database),
      } as never);
      const s = await setUp(storeFixture, `script-ending-${ending}`, {
        commands: new CommandTools({
          database,
          registry: {} as never,
          administration: {} as never,
          requests: () => undefined,
          secretDigestKey: Buffer.alloc(32),
        }),
      });
      const sent = Promise.withResolvers<void>();
      const end = Promise.withResolvers<void>();
      const marker = "private-page-marker";
      const page = { tabId: "tab-1", targetId: "target-1", sessionId: "cdp-1" };
      const repl = new BrowserReplService({
        port: {
          listPages: async () => [
            { tabId: page.tabId, title: marker, url: "https://example.test", profile: "Work" },
          ],
          openPage: async () => page,
          newPage: async () => page,
          command: async () => {
            sent.resolve();
            await end.promise;
            throw new OperationOutcomeUnknown(agentOperationEndingSentence(ending));
          },
          subscribe: () => () => {},
        },
      });
      s.runBrowserScript.mockImplementation(({ code, signal, recheck }) =>
        repl.execute("script-ending", code, signal, undefined, recheck),
      );
      const input = {
        ...script,
        code: `
          const [tab] = await pages();
          print(tab.title);
          const page = await openPage(tab.tabId);
          try { await page.cdp("Runtime.evaluate", { expression: "1" }); } catch {}
          throw new Error(tab.title + "x".repeat(8120) + "end-of-private-error");
        `,
        operationKey: "script-ending",
      };
      const running = s.call("browser_use", input);
      try {
        await Promise.race([sent.promise, running]);
        const row = await database
          .selectFrom("agentOperations")
          .select("id")
          .where("operationKey", "=", input.operationKey)
          .executeTakeFirstOrThrow();
        // A command already sent can receive the reason before the executor's abort arrives.
        const elsewhere = new AgentWorkService({ store: storeFixture.store });
        if (ending === "stopped") {
          expect(
            await elsewhere.stop({ ownerUserId: s.f.userId, connectionId: s.agent.id }),
          ).toMatchObject({ stopped: true });
        } else if (ending === "disconnected") {
          await commands(storeFixture, s.f.userId).revoke(s.agent.id);
        }
        end.resolve();
        const result = await running;
        const receipt = {
          status: "unknown",
          operationId: row.id,
          next: agentOperationEndingSentence(ending),
        };
        expect(result.structuredContent).toMatchObject(receipt);
        const stored = await database
          .selectFrom("agentOperations")
          .select(["outcome", "ending", "resultSummary"])
          .where("id", "=", row.id)
          .executeTakeFirstOrThrow();
        expect(stored).toMatchObject({ outcome: "unknown", ending });
        const activity = await reads["connections.activity"]({ connectionId: s.agent.id }, {
          session: { id: "session", user: { id: s.f.userId, disabledAt: null } },
        } as never);
        expect(activity).toMatchObject({
          ok: true,
          data: { operations: [expect.objectContaining({ id: row.id, ending })] },
        });
        expect(JSON.stringify(activity)).not.toContain(marker);
        // The agent reads its own history again once the person resumes it.
        if (ending === "stopped")
          await elsewhere.resume({ ownerUserId: s.f.userId, connectionId: s.agent.id });
        if (ending === "disconnected") {
          await expect(s.call("opensteer_state", { area: "activity" })).rejects.toMatchObject({
            code: 401,
          });
        } else {
          const agentActivity = await s.ok("opensteer_state", { area: "activity" });
          expect(agentActivity).toMatchObject({
            view: { operations: [expect.objectContaining({ id: row.id, ending })] },
          });
          expect(JSON.stringify(agentActivity)).not.toContain(marker);
          const replay = await s.call("browser_use", { ...input, operationId: row.id });
          expect(replay.structuredContent).toMatchObject(receipt);
          if (ending === "contact-lost") expect(JSON.stringify(replay)).toContain(marker);
          else expect(JSON.stringify(replay)).not.toContain(marker);
        }
        if (ending === "contact-lost") {
          expect(result.content).toContainEqual({ type: "text", text: marker });
          const diagnostic = (result.structuredContent as { error: { message: string } }).error
            .message;
          expect(diagnostic).toContain(`Script error: ${marker}`);
          expect(diagnostic).not.toContain("end-of-private-error");
          expect(Buffer.byteLength(diagnostic)).toBeLessThanOrEqual(8192);
          expect(stored.resultSummary).toMatchObject({ scriptError: { message: diagnostic } });
        } else {
          expect(JSON.stringify(result)).not.toContain(marker);
          expect(stored.resultSummary).toBeNull();
        }
      } finally {
        end.resolve();
        await running.catch(() => undefined);
        await repl.close();
      }
    });

  it("answers the call Disconnect cut through MCP with its result: unknown, because the person disconnected; then refuses what comes next", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const s = await setUp(storeFixture, "disconnect-answers");
    const held = s.holdNext();
    const running = s.call("browser_use", { ...script, operationKey: "cut-by-disconnect" });
    try {
      await held.started;
      // As the runtime wires it: the cleanup's own cause reaches the work it cuts.
      const disconnect = commands(storeFixture, s.f.userId, {
        stopper: {
          stop: async () => {},
          stopDirectOperation: (attempt, cleanup) =>
            s.agentWork.stopDirectOperation(attempt.id, connectionCleanupEnding(cleanup.reason)),
        },
        afterStop: (connectionId, reason, cause) =>
          s.agentWork.closeConnection(
            AgentConnectionIdSchema.parse(connectionId),
            reason === "disconnect",
            connectionCleanupEnding(cause),
          ),
      });
      await disconnect.revoke(s.agent.id);
      // The call in flight is answered on its own request, never cut as a broken connection.
      const result = await running;
      const operationId = (result.structuredContent as { operationId: never }).operationId;
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          status: "unknown",
          error: {
            code: "access_changed",
            message: "The person disconnected this agent.",
            next: "Part of it may have happened. Check the current state before doing anything else.",
          },
        },
      });
      // The Disconnect's evidence is as it was: an unknown outcome, ended, contact lost.
      const row = await database
        .selectFrom("agentOperations")
        .select(["state", "outcome", "ending", "terminalEvidenceAt", "contactLostAt"])
        .where("id", "=", operationId)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({
        state: "unknown",
        outcome: "unknown",
        ending: "disconnected",
        terminalEvidenceAt: expect.any(Date),
        contactLostAt: expect.any(Date),
      });
      const [listed] = (
        await listAgentOperations(database, {
          userId: s.f.userId,
          connectionId: s.agent.id,
          limit: 1,
        })
      ).operations;
      expect(operationRow(listed!).detail).toBe("Disconnected");
      // Anything new from that connection is refused: its credential ended with the Disconnect.
      await expect(
        s.call("browser_use", { ...script, operationKey: "after" }),
      ).rejects.toMatchObject({
        code: 401,
      });
    } finally {
      held.release();
      await running.catch(() => undefined);
    }
  });

  for (const cut of ["Disconnect", "a narrowed grant", "a widened grant", "a raised mode"] as const)
    it(`answers a read in flight when ${cut} moves the agent's access with the Home's words alone, at once`, async ({
      storeFixture,
    }) => {
      const store = Promise.withResolvers<void>();
      const reading = Promise.withResolvers<void>();
      const s = await setUp(storeFixture, `read-in-flight-${cut.replaceAll(" ", "-")}`, {
        ...(cut === "a raised mode" ? { accessMode: "approval-required" as const } : {}),
        discoverSources: {
          tabs: {
            // A slow store read, which answers inside the window the change opens.
            project: async () => {
              reading.resolve();
              await store.promise;
              return { tabs: [], layout: { revision: 0, items: [] } };
            },
          },
        },
      });
      const discovered = s.call("discover", { id: createId("tab") });
      expect(
        await Promise.race([reading.promise.then(() => true), discovered.then(() => false)]),
      ).toBe(true);
      const change = commands(storeFixture, s.f.userId, {
        afterStop: (connectionId, reason, cause) =>
          s.agentWork.closeConnection(
            AgentConnectionIdSchema.parse(connectionId),
            reason === "disconnect",
            connectionCleanupEnding(cause),
          ),
      });
      const startedAt = Date.now();
      if (cut === "Disconnect") await change.revoke(s.agent.id);
      else if (cut === "a raised mode")
        await change.update(s.agent.id, { accessMode: "full-access" });
      else
        await change.update(s.agent.id, {
          grant: {
            scope: "selected",
            tasks: false,
            resources:
              cut === "a widened grant"
                ? [
                    { kind: "browser-profile", profileId: profile },
                    { kind: "browser-profile", profileId: other },
                  ]
                : [],
          },
        });
      // A widening or a raised mode stops nothing: the change reaches the agent's work with its
      // next request, which finds its authority moved.
      const next =
        cut === "a widened grant" || cut === "a raised mode"
          ? s.call("browser_profile_list", {})
          : undefined;
      // The slow store has not answered: the read is answered once the change reaches its
      // work (at once for a read, which is no work the change stops), never by the store.
      const result = await discovered;
      await next;
      store.resolve();
      // What happened to the connection in the Home's words, and none of what the read found: not
      // even the profile it would have listed.
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          error:
            cut === "Disconnect"
              ? {
                  code: "access_changed",
                  message: "The person disconnected this agent.",
                  next: null,
                }
              : {
                  code: "access_changed",
                  message: "The person changed this agent's access.",
                  next: "Call again; it now answers under the changed access.",
                },
        },
      });
      expect(Object.keys(result.structuredContent as object)).toEqual(["error"]);
      expect(JSON.stringify(result)).not.toMatch(/Work|Other|items/u);
    });

  for (const [state, cut, how] of [
    ["completed", "Disconnect", "carried out"],
    ["completed", "a narrowed grant", "carried out"],
    ["failed", "Disconnect", "carried out"],
    ["unknown", "Disconnect", "carried out"],
    ["completed", "Disconnect", "saved"],
    ["completed", "a narrowed grant", "saved"],
    ["completed", "a lowered mode", "saved"],
    ["completed", "a grant narrowed and given back", "saved"],
    ["failed", "Disconnect", "saved"],
  ] as const)
    it(`answers a ${state} script that returns after ${cut} is ${how} with its receipt alone`, async ({
      storeFixture,
    }) => {
      const s = await setUp(storeFixture, `in-window-${state}-${cut.replaceAll(" ", "-")}`);
      const held = s.holdNext();
      if (state !== "completed") {
        const execute = s.runBrowserScript.getMockImplementation()!;
        s.runBrowserScript.mockImplementationOnce(async (input) => {
          await execute(input);
          return {
            content: [{ type: "text", text: "private-script-output" }],
            isError: true,
            structuredContent: {
              error:
                state === "unknown"
                  ? { code: "outcome-unknown", message: "private-reply", performed: [] }
                  : { code: "script_error", message: "private-failure", performed: [] },
            },
          };
        });
      }
      const running = s.call("browser_use", { ...script, operationKey: "in-window" });
      try {
        await held.started;
        // The change reaches the agent's work before its stop reaches the work: the work ends in
        // between (here, with no stop at all).
        const change = commands(storeFixture, s.f.userId);
        const changed =
          cut === "a lowered mode"
            ? { accessMode: "approval-required" as const }
            : { grant: { scope: "selected" as const, tasks: false, resources: [] } };
        if (how === "saved") {
          await save(storeFixture, s, cut === "Disconnect" ? null : changed);
          if (cut === "a grant narrowed and given back")
            await save(storeFixture, s, { grant: granted });
        } else if (cut === "Disconnect") await change.revoke(s.agent.id);
        else await change.update(s.agent.id, changed);
        held.release();
        const result = await running;
        const row = await storeFixture.database
          .selectFrom("agentOperations")
          .select(["id", "state", "resultSummary", "terminalEvidenceAt"])
          .where("operationKey", "=", "in-window")
          .executeTakeFirstOrThrow();
        expect(row.state).toBe(state);
        const why = cut === "Disconnect" ? "ended" : "changed";
        expect(result.structuredContent).toEqual(
          state === "completed"
            ? {
                status: "completed",
                operationId: row.id,
                next: `It completed. Its result was withheld because this agent's access ${why}. Do not repeat it.`,
              }
            : state === "failed"
              ? {
                  status: "failed",
                  operationId: row.id,
                  next: `It failed. Its details were withheld because this agent's access ${why}. Check the current state before trying again.`,
                  isError: true,
                }
              : {
                  status: "unknown",
                  operationId: row.id,
                  next: "The Home lost track of whether this took effect. Check the current state before doing anything else; never repeat it blindly.",
                },
        );
        // No byte of the work's own answer.
        expect(JSON.stringify(result)).not.toMatch(
          /private-script-output|private-reply|private-failure|"done"|summary|profileId/u,
        );
        // Its end is written down all the same, so the change finishes.
        expect(row).toMatchObject({ resultSummary: null, terminalEvidenceAt: expect.any(Date) });
        await change.effects.driveCleanups();
        expect(
          await storeFixture.database
            .selectFrom("agentConnections")
            .select("cleanupCompletedAt")
            .where("id", "=", s.agent.id)
            .executeTakeFirstOrThrow(),
        ).toEqual({ cleanupCompletedAt: expect.any(Date) });
      } finally {
        held.release();
        await running.catch(() => undefined);
      }
    });

  it("answers a script in full when the agent's access was only widened while it ran", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "in-window-widened");
    const held = s.holdNext();
    const running = s.call("browser_use", { ...script, operationKey: "in-window" });
    try {
      await held.started;
      await save(storeFixture, s, {
        grant: {
          scope: "selected",
          tasks: false,
          resources: [
            { kind: "browser-profile", profileId: profile },
            { kind: "browser-profile", profileId: other },
          ],
        },
      });
      held.release();
      const result = await running;
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ status: "completed", profileId: profile });
      expect(JSON.stringify(result)).not.toContain("withheld");
    } finally {
      held.release();
      await running.catch(() => undefined);
    }
  });

  it("answers a read that ends after a Disconnect is saved with the Home's words alone", async ({
    storeFixture,
  }) => {
    const store = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const s = await setUp(storeFixture, "in-window-read", {
      discoverSources: {
        tabs: {
          project: async () => {
            reading.resolve();
            await store.promise;
            return { tabs: [], layout: { revision: 0, items: [] } };
          },
        },
      },
    });
    const discovered = s.call("discover", { id: createId("tab") });
    try {
      await reading.promise;
      await save(storeFixture, s, null);
      store.resolve();
      expect((await discovered).structuredContent).toEqual({
        error: {
          code: "access_changed",
          message: "The person disconnected this agent.",
          next: null,
        },
      });
    } finally {
      store.resolve();
      await discovered.catch(() => undefined);
    }
  });

  for (const [change, message] of [
    ["ended", "This connected agent's access ended."],
    ["expired", "This agent's access expired."],
    ["disconnected", "The person disconnected this agent."],
    ["answered before Disconnect", "The person disconnected this agent."],
  ] as const)
    it(`answers a waiting question with its receipt before cleanup (${change})`, async ({
      storeFixture,
    }) => {
      const { database, store } = storeFixture;
      const s = await setUp(storeFixture, "question-change", { person: true });
      const question = { title: "Pick a day", questions: [{ question: "When?" }] };
      const { operationId, requestId } = z
        .object({ operationId: AgentOperationIdSchema, requestId: RequestIdSchema })
        .parse(await s.ok("ask_person", question));
      const again = () => s.call("ask_person", { ...question, operationId });
      // The repeat is already waiting when the change commits. Its cleanup has yet to run.
      const get = store.requests.get.bind(store.requests);
      vi.spyOn(store.requests, "get").mockImplementationOnce(async (id) => {
        if (change === "answered before Disconnect")
          await s.agentWork.respond({
            requestId,
            expectedRevision: (await store.requests.revision(requestId))!,
            resolvedBy: s.f.userId,
            response: { kind: "form", answers: { question_1: ["Tuesday"] } },
          });
        if (change === "expired")
          await database
            .updateTable("agentConnections")
            .set({ expiresAt: new Date(Date.now() - 1_000) })
            .where("id", "=", s.agent.id)
            .execute();
        else {
          await save(storeFixture, s, null);
          if (change === "ended")
            await database
              .updateTable("agentConnections")
              .set({ revokedCause: "token-reuse" })
              .where("id", "=", s.agent.id)
              .execute();
        }
        return get(id);
      });
      const result = await again();
      expect(
        await database
          .selectFrom("agentOperations")
          .select(["id", "state", "outcome", "terminalEvidenceAt", "handedOffAt"])
          .where("connectionId", "=", s.agent.id)
          .execute(),
      ).toEqual([
        {
          id: operationId,
          state: "refused",
          outcome: "refused",
          terminalEvidenceAt: expect.any(Date),
          handedOffAt: null,
        },
      ]);
      expect((await get(requestId))?.status).toBe(
        change === "answered before Disconnect" ? "fulfilled" : "cancelled",
      );
      const receipt = {
        error: { code: "access_changed", message, next: "Nothing was sent." },
        operationId,
        status: "refused",
      };
      expect(result.structuredContent).toEqual(receipt);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify(receipt) }]);
      await expect(again()).rejects.toMatchObject({ code: 401 });
    });

  for (const reason of ["company hold", "standing read error"] as const)
    it(`keeps a question open during a temporary ${reason}`, async ({ storeFixture }) => {
      const { database, store } = storeFixture;
      const s = await setUp(storeFixture, "temporary-hold", { person: true });
      const question = { title: "Pick a day", questions: [{ question: "When?" }] };
      const { operationId, requestId } = z
        .object({ operationId: AgentOperationIdSchema, requestId: RequestIdSchema })
        .parse(await s.ok("ask_person", question));
      const again = () => s.call("ask_person", { ...question, operationId });
      const service = lastService!;
      const present = service.presentationContext.bind(service);
      vi.spyOn(service, "presentationContext").mockImplementationOnce(async (...args) => {
        const context = await present(...args);
        if (reason === "company hold")
          putCompanyInForce(database, { name: "Acme", limits: { companyOnly: ["agents"] } });
        else vi.spyOn(database, "executeQuery").mockRejectedValueOnce(new Error("Unavailable"));
        return context;
      });
      try {
        const result = await again();
        expect(result.structuredContent).toMatchObject({ operationId, status: "unknown" });
        expect(JSON.stringify(result)).not.toMatch(/Nothing was sent|Pick a day|When\?/u);
      } finally {
        putCompanyInForce(database, null);
      }
      await s.agentWork.respond({
        requestId,
        expectedRevision: (await store.requests.revision(requestId))!,
        resolvedBy: s.f.userId,
        response: { kind: "form", answers: { question_1: ["Tuesday"] } },
      });
      expect((await again()).structuredContent).toMatchObject({
        operationId,
        status: "completed",
        answer: "Tuesday",
      });
    });

  it("settles a plugin's question when its parent has been revoked", async ({ storeFixture }) => {
    const { database, store } = storeFixture;
    const grant = { scope: "everything" } as const;
    const s = await setUp(storeFixture, "question-parent", { grant, person: true });
    const { userId } = s.f;
    const { pluginId } = await publishTestPlugin(database, {
      ownerId: userId,
      name: "Notes",
      originConnectionId: s.agent.id,
      publishKey: randomUUID(),
      pages: { sha256: "a".repeat(64), sizeBytes: 12 },
      pageSource: "pages",
    });
    await new AgentConnectionStore(database).bindPlugin({
      userId,
      pluginId,
      subject: { kind: "connection", agentConnectionId: s.agent.id },
      connection: { grant, accessMode: "full-access" },
      widening: "parent-delegation",
    });
    const child = await database
      .selectFrom("agentConnections")
      .select("id")
      .where("parentConnectionId", "=", s.agent.id)
      .executeTakeFirstOrThrow();
    const service = lastService!;
    const childId = AgentConnectionIdSchema.parse(child.id);
    const resolve = () => service.pluginCaller(userId, childId);
    const caller = await resolve();
    const question = { title: "Pick a day", questions: [{ question: "When?" }] };
    const present = service.presentationContext.bind(service);
    vi.spyOn(service, "presentationContext").mockImplementationOnce(async (...args) => {
      // Only the parent has ended. The child's own row still stands.
      await database
        .updateTable("agentConnections")
        .set({ revokedAt: new Date(), revokedCause: "person" })
        .where("id", "=", s.agent.id)
        .execute();
      return present(...args);
    });
    const result = await service.callInternalToolResult(caller, resolve, "ask_person", question, {
      operationKey: "question",
      hold: false,
    });
    const row = await database
      .selectFrom("agentOperations")
      .select(["id", "state", "requestId", "handedOffAt"])
      .where("connectionId", "=", childId)
      .executeTakeFirstOrThrow();
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { operationId: row.id, status: "refused" },
    });
    expect(row).toMatchObject({ state: "refused", handedOffAt: null });
    expect((await store.requests.get(row.requestId!))?.status).toBe("cancelled");
  });

  it("uses the authenticated caller for a question answered through tool_call", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "question-proxy", { person: true });
    const service = lastService!;
    const caller = await service.options.callers.authenticate(s.agent.token);
    const thread = await storeFixture.store.getThreadForOwner(s.f.threadId, s.f.userId);
    // A Run registers the proxy. Supply the connection as the authenticated caller of the request.
    const server = await service.createServer({
      kind: "run",
      key: `run:${s.f.runId}`,
      userId: s.f.userId,
      accessMode: "full-access",
      thread: thread!,
      claims: { ...fixtureRunScope(s.f), toolExposure: "deferred-proxy" },
    });
    const [outgoing, incoming] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "proxy", version: "1" });
    const call: { ended?: Promise<"disconnected"> } = {};
    const answer = service.callToolResult.bind(service);
    vi.spyOn(service, "callToolResult").mockImplementationOnce(async (...args) => {
      const result = await answer(...args);
      await save(storeFixture, s, null);
      call.ended = Promise.resolve("disconnected");
      return result;
    });
    await server.connect(incoming);
    const receive = incoming.onmessage!;
    incoming.onmessage = (message, extra) =>
      receive(message, {
        ...extra,
        authInfo: { token: s.agent.token, clientId: "test", scopes: [], extra: { caller, call } },
      });
    try {
      await client.connect(outgoing);
      const result = await client.callTool({
        name: "tool_call",
        arguments: {
          name: "ask_person",
          arguments: { title: "Pick a day", questions: [{ question: "When?" }] },
        },
      });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          operationId: expect.any(String),
          status: "refused",
          error: { message: "The person disconnected this agent.", next: "Nothing was sent." },
        },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("directs a pending question back to the same operation after narrowing", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "question-narrowed", {
      person: true,
      grant: {
        ...granted,
        resources: [...granted.resources, { kind: "browser-profile", profileId: other }],
      },
    });
    const question = { title: "Pick a day", questions: [{ question: "When?" }] };
    const { operationId } = await s.ok("ask_person", question);
    const again = () => s.call("ask_person", { ...question, operationId });
    const service = lastService!;
    const present = service.presentationContext.bind(service);
    // The wait has read pending. Saving the narrower grant closes its Request.
    vi.spyOn(service, "presentationContext").mockImplementationOnce(async (...args) => {
      await save(storeFixture, s, { grant: granted });
      return present(...args);
    });
    const result = await again();
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      status: "pending",
      operationId,
      next: "The person changed this agent's access. Call again with this operationId; it now answers under the changed access.",
    });
    expect(await again()).toMatchObject({
      isError: true,
      structuredContent: { status: "refused", operationId },
    });
  });

  it("keeps the operation number when an unkeyed executor outlasts retirement", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "retired-handoff");
    const held = s.holdNext({ ignoreAbort: true });
    const running = s.call("browser_use", script);
    try {
      await held.started;
      const { id } = await storeFixture.database
        .selectFrom("agentOperations")
        .select("id")
        .where("connectionId", "=", s.agent.id)
        .where("state", "=", "handed-off")
        .executeTakeFirstOrThrow();
      await commands(storeFixture, s.f.userId).update(s.agent.id, {
        grant: { scope: "selected", tasks: false, resources: [] },
      });
      expect((await running).structuredContent).toEqual({
        status: "unknown",
        operationId: id,
        next: agentOperationEndingSentence("contact-lost"),
      });
    } finally {
      held.release();
      await running;
    }
  });

  for (const finished of [false, true])
    it(`keeps the operation number when another call ${finished ? "finishes" : "starts"} pending work before narrowing`, async ({
      storeFixture,
    }) => {
      const s = await setUp(storeFixture, "pending-handoff", { accessMode: "approval-required" });
      const { operationId, requestId } = z
        .object({ operationId: AgentOperationIdSchema, requestId: RequestIdSchema })
        .parse(await s.ok("browser_use", script));
      const service = lastService!;
      const present = service.presentationContext.bind(service);
      const held = s.holdNext();
      let running: ReturnType<typeof s.call> | undefined;
      // The first call has read pending. Another call takes up the approval before it answers.
      vi.spyOn(service, "presentationContext").mockImplementationOnce(async (...args) => {
        await s.agentWork.respond({
          requestId,
          expectedRevision: (await storeFixture.store.requests.revision(requestId))!,
          resolvedBy: s.f.userId,
          response: { kind: "form", answers: { decision: ["allow"] } },
        });
        running = s.call("browser_use", { ...script, operationId });
        await held.started;
        if (finished) {
          held.release();
          await running;
        }
        await save(storeFixture, s, { grant: { scope: "selected", tasks: false, resources: [] } });
        return present(...args);
      });
      try {
        const result = await s.call("browser_use", { ...script, operationId });
        expect(result.structuredContent).toEqual({
          status: finished ? "completed" : "unknown",
          operationId,
          next: finished
            ? "It completed. Its result was withheld because this agent's access changed. Do not repeat it."
            : agentOperationEndingSentence("contact-lost"),
        });
      } finally {
        held.release();
        await running;
      }
    });

  it("waits for an approved handoff crossing expiry before answering the other call", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const s = await setUp(storeFixture, "expiry-handoff", { accessMode: "approval-required" });
    const operationKey = "across-expiry";
    const { operationId, requestId } = z
      .object({ operationId: AgentOperationIdSchema, requestId: RequestIdSchema })
      .parse(await s.ok("browser_use", { ...script, operationKey }));
    const service = lastService!;
    const present = service.presentationContext.bind(service);
    const pending = Promise.withResolvers<void>();
    const checkAccess = Promise.withResolvers<void>();
    vi.spyOn(service, "presentationContext").mockImplementationOnce(async (...args) => {
      pending.resolve();
      await checkAccess.promise;
      return present(...args);
    });
    let answered = false;
    const waiting = s.call("browser_use", { ...script, operationId }).then((result) => {
      answered = true;
      return result;
    });
    const held = s.holdNext();
    const resume = () =>
      s.agentWork.run({
        ownerUserId: s.f.userId,
        agentConnectionId: s.agent.id,
        operationKey,
        tool: "browser_use",
        input: script,
        target: {
          grant: { kind: "browser-profile", profileId: profile },
          name: "Work",
          device: null,
        },
        effect: "write",
        calls: script.code,
        execute: ({ signal }) => s.execute(signal),
      });
    let running: ReturnType<typeof resume> | undefined;
    const blocked = async () => {
      const { rows } = await sql<{ query: string }>`
        select query from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and cardinality(pg_blocking_pids(pid)) > 0`.execute(database);
      return rows.map(({ query }) => query);
    };
    try {
      await pending.promise;
      await s.agentWork.respond({
        requestId,
        expectedRevision: (await store.requests.revision(requestId))!,
        resolvedBy: s.f.userId,
        response: { kind: "form", answers: { decision: ["allow"] } },
      });
      // Hold the last write of the handoff after it has locked the live connection and work.
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const lock = database.transaction().execute(async (tx) => {
        await tx
          .selectFrom("agentOperations")
          .select("id")
          .where("id", "=", operationId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
        locked.resolve();
        await release.promise;
      });
      try {
        await Promise.race([locked.promise, lock]);
        running = resume();
        await vi.waitFor(
          async () => expect((await blocked()).join(" ")).toMatch(/update "agent_operations"/iu),
          { timeout: 5_000 },
        );
        const { expiresAt } = await database
          .selectFrom("agentConnections")
          .select("expiresAt")
          .where("id", "=", s.agent.id)
          .executeTakeFirstOrThrow();
        vi.setSystemTime(expiresAt);
        checkAccess.resolve();
        // Let the receipt reach the same transaction fence before the handoff commits.
        await vi.waitFor(async () => expect(answered || (await blocked()).length >= 2).toBe(true), {
          timeout: 5_000,
        });
      } finally {
        release.resolve();
        await lock;
      }
      await held.started;
      expect((await waiting).structuredContent).toMatchObject({ operationId, status: "unknown" });
    } finally {
      vi.useRealTimers();
      checkAccess.resolve();
      held.release();
      await Promise.allSettled([waiting, running]);
    }
  });

  for (const state of ["handed-off", "completed"] as const)
    it(`keeps the outcome of an approval another call resumed before Disconnect (${state})`, async ({
      storeFixture,
    }) => {
      const s = await setUp(storeFixture, "resumed-approval", { accessMode: "approval-required" });
      const { operationId, requestId } = z
        .object({ operationId: AgentOperationIdSchema, requestId: RequestIdSchema })
        .parse(await s.ok("browser_use", script));
      const again = () => s.call("browser_use", { ...script, operationId });
      const service = lastService!;
      const present = service.presentationContext.bind(service);
      const held = s.holdNext();
      let running: ReturnType<typeof again> | undefined;
      // This call has read pending. Another call resumes the approval before the final access read.
      vi.spyOn(service, "presentationContext").mockImplementationOnce(async (...args) => {
        await s.agentWork.respond({
          requestId,
          expectedRevision: (await storeFixture.store.requests.revision(requestId))!,
          resolvedBy: s.f.userId,
          response: { kind: "form", answers: { decision: ["allow"] } },
        });
        running = again();
        await held.started;
        if (state === "completed") {
          held.release();
          await running;
        }
        await save(storeFixture, s, null);
        return present(...args);
      });
      try {
        const result = await again();
        expect(s.runBrowserScript).toHaveBeenCalledOnce();
        expect(result.structuredContent).toMatchObject({
          operationId,
          status: state === "completed" ? "completed" : "unknown",
        });
        expect(JSON.stringify(result)).not.toContain(requestId);
      } finally {
        held.release();
        await running;
      }
    });

  it("answers a question again while the agent has the access it asked under", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "question-again", { person: true });
    const question = {
      title: "Pick a day",
      questions: [{ question: "When should it arrive?" }],
      operationKey: "ask",
    };
    const asked = z
      .object({
        status: z.literal("pending"),
        operationId: AgentOperationIdSchema,
        requestId: RequestIdSchema,
      })
      .parse((await s.call("ask_person", question)).structuredContent);
    const revision = await storeFixture.store.requests.revision(asked.requestId);
    await s.agentWork.respond({
      requestId: asked.requestId,
      expectedRevision: revision!,
      resolvedBy: s.f.userId,
      response: { kind: "form", answers: { question_1: ["Tuesday"] } },
    });
    const again = async () => (await s.call("ask_person", question)).structuredContent;
    expect(await again()).toMatchObject({ status: "completed", answer: "Tuesday" });
    const resources = [{ kind: "browser-profile" as const, profileId: profile }];
    await save(storeFixture, s, {
      grant: {
        scope: "selected",
        tasks: false,
        resources: [...resources, { kind: "browser-profile", profileId: other }],
      },
    });
    expect(await again()).toMatchObject({ status: "completed", answer: "Tuesday" });
    await save(storeFixture, s, { grant: { scope: "selected", tasks: false, resources } });
    const receipt = {
      status: "completed",
      operationId: asked.operationId,
      next: "It completed. Its result was withheld because this agent's access changed. Do not repeat it.",
    };
    expect(await again()).toEqual(receipt);
    await commands(storeFixture, s.f.userId).effects.driveCleanups();
    expect(await again()).toEqual(receipt);
  });

  it("replays a stored operation only while its target is in the grant; outside it, it reads as no operation at all", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "replay-target", {
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "browser-profile", profileId: profile },
          { kind: "browser-profile", profileId: other },
        ],
      },
    });
    const execute = s.runBrowserScript.getMockImplementation()!;
    s.runBrowserScript.mockImplementationOnce(async (input) => {
      await execute(input);
      return {
        content: [{ type: "text", text: "private-script-output" }],
        isError: true,
        structuredContent: {
          error: {
            code: "outcome-unknown",
            message: "private-reply",
            performed: ["private-receipt"],
          },
        },
      };
    });
    const first = await s.call("browser_use", { ...script, operationKey: "replayed" });
    const operationId = (first.structuredContent as { operationId: string }).operationId;
    // Inside the grant, the replay returns what it returns today.
    const inside = await s.call("browser_use", { ...script, operationId });
    expect(JSON.stringify(inside)).toContain("private-reply");
    // The person narrows the grant: the profile is no longer in it; the other one still is.
    await commands(storeFixture, s.f.userId).update(s.agent.id, {
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: other }],
      },
    });
    const fresh = await s.call("browser_use", { ...script, operationKey: "fresh" });
    expect(fresh).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "not_found" } },
    });
    const replayed = await s.call("browser_use", { ...script, operationId });
    const unknownOperation = await s.call("browser_use", {
      ...script,
      operationId: createId("agentOperation"),
    });
    // Exactly as an operation that does not exist: nothing of the row, no advice.
    expect(replayed).toEqual(unknownOperation);
    expect(JSON.stringify(replayed)).not.toMatch(/private-|outcome-unknown|bpr_/u);
    // A repeat by its key alone reads exactly as an unknown operation and never reuses the key.
    const repeated = await s.call("browser_use", { ...script, operationKey: "replayed" });
    expect(repeated).toEqual(unknownOperation);
  });

  for (const scope of ["selected", "everything"] as const) {
    it(`hides a completed browser_use receipt once its profile is archived (${scope})`, async ({
      storeFixture,
    }) => {
      const s = await setUp(storeFixture, `archived-receipt-${scope}`, {
        grant:
          scope === "everything"
            ? { scope: "everything" }
            : {
                scope: "selected",
                tasks: false,
                resources: [
                  { kind: "browser-profile", profileId: profile },
                  { kind: "browser-profile", profileId: other },
                ],
              },
      });
      const first = await s.call("browser_use", {
        ...script,
        operationKey: "completed-before-archive",
      });
      expect(first.isError).not.toBe(true);
      const operationId = (first.structuredContent as { operationId: string }).operationId;
      // While the profile is active, replaying the operationId returns the completed receipt.
      const before = await s.call("browser_use", { ...script, operationId });
      expect(before.isError).not.toBe(true);
      expect(before.structuredContent).toMatchObject({ operationId, status: "completed" });
      // Archive the profile with the connection's grant intact.
      await storeFixture.database
        .updateTable("browserProfiles")
        .set({ archivedAt: new Date() })
        .where("id", "=", profile)
        .execute();
      const replayed = await s.call("browser_use", { ...script, operationId });
      const unknownOperation = await s.call("browser_use", {
        ...script,
        operationId: createId("agentOperation"),
      });
      // Exactly as an unknown operationId: same code, same words, nothing of the receipt.
      expect(replayed).toEqual(unknownOperation);
      expect(replayed).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "not_found" } },
      });
      // A fresh call is refused as unavailable, and a repeat by operationKey alone reads as an unknown operation.
      const fresh = await s.call("browser_use", { ...script, operationKey: "after-archive" });
      expect(fresh).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "not_found" } },
      });
      expect(
        await s.call("browser_use", { ...script, operationKey: "completed-before-archive" }),
      ).toEqual(unknownOperation);
    });
  }

  it("refuses key-only replay of an archived profile's receipt even when another active profile resolves implicitly", async ({
    storeFixture,
  }) => {
    const profileA = createId("browserProfile") as BrowserProfileId;
    const profileB = createId("browserProfile") as BrowserProfileId;
    const home = { runnerId: createId("runner"), name: "Mac" };
    let activeProfiles: { id: BrowserProfileId; name: string }[] = [
      { id: profileA, name: "Profile A" },
    ];
    const s = await setUp(storeFixture, "implicit-profile-key-replay", {
      grant: { scope: "everything" },
      profiles: async () => activeProfiles.map((entry) => ({ ...entry, home })),
    });
    // Start with only profileA active for this owner.
    await storeFixture.database
      .deleteFrom("browserProfiles")
      .where("ownerId", "=", s.f.userId)
      .execute();
    await storeFixture.database
      .insertInto("browserProfiles")
      .values({
        archivedAt: null,
        id: profileA,
        name: "Profile A",
        ownerId: s.f.userId,
        homeRunnerId: s.f.runnerId,
        purpose: "person",
      })
      .execute();

    // 1. Completed, failed, and unknown operations on profileA with no explicit profileId.
    const completedFirst = await s.call("browser_use", {
      code: 'print("done")',
      operationKey: "implicit-completed",
    });
    expect(completedFirst.isError).not.toBe(true);
    const completedOpId = (completedFirst.structuredContent as { operationId: string }).operationId;

    s.runBrowserScript.mockImplementationOnce(async () => ({
      content: [{ type: "text", text: "script-failed-secret" }],
      isError: true,
      structuredContent: {
        error: { code: "script-error", message: "private-failed-detail", performed: [] },
      },
    }));
    const failedFirst = await s.call("browser_use", {
      code: 'print("fail")',
      operationKey: "implicit-failed",
    });
    expect(failedFirst.structuredContent).toMatchObject({ status: "failed" });

    s.runBrowserScript.mockImplementationOnce(async () => ({
      content: [{ type: "text", text: "script-unknown-secret" }],
      isError: true,
      structuredContent: {
        error: {
          code: "outcome-unknown",
          message: "private-unknown-detail",
          performed: ["private-step"],
        },
      },
    }));
    const unknownFirst = await s.call("browser_use", {
      code: 'print("unknown")',
      operationKey: "implicit-unknown",
    });
    expect(unknownFirst.structuredContent).toMatchObject({ status: "unknown" });
    expect(s.runBrowserScript).toHaveBeenCalledTimes(3);

    // 2. Archive profileA and add active profileB as the only active profile.
    await storeFixture.database
      .updateTable("browserProfiles")
      .set({ archivedAt: new Date() })
      .where("id", "=", profileA)
      .execute();
    await storeFixture.database
      .insertInto("browserProfiles")
      .values({
        archivedAt: null,
        id: profileB,
        name: "Profile B",
        ownerId: s.f.userId,
        homeRunnerId: s.f.runnerId,
        purpose: "person",
      })
      .execute();
    activeProfiles = [{ id: profileB, name: "Profile B" }];

    const unknownOperation = await s.call("browser_use", {
      code: 'print("done")',
      operationId: createId("agentOperation"),
    });

    // 3. Replaying by operationKey alone (no profileId) must read exactly as an unknown operation,
    // never return profileA's completed/failed/unknown receipt, and never execute on profileB.
    for (const [key, code] of [
      ["implicit-completed", 'print("done")'],
      ["implicit-failed", 'print("fail")'],
      ["implicit-unknown", 'print("unknown")'],
      // Even with mismatched arguments, stored target authorization must refuse before conflict.
      ["implicit-completed", 'print("different")'],
    ] as const) {
      const replayed = await s.call("browser_use", { code, operationKey: key });
      expect(replayed, key).toEqual(unknownOperation);
      expect(JSON.stringify(replayed)).not.toContain(completedOpId);
      expect(JSON.stringify(replayed)).not.toContain("private-");
    }
    expect(s.runBrowserScript).toHaveBeenCalledTimes(3);

    // 4. Direct AgentWorkService.run() also authorizes existing.target.grant (profileA) before
    // argument comparison or returning any receipt, even when operation.target resolves to profileB.
    const executeSpy = vi.fn(async () => ({ summary: "ran-on-b" }));
    for (const [key, code] of [
      ["implicit-completed", 'print("done")'],
      ["implicit-failed", 'print("fail")'],
      ["implicit-unknown", 'print("unknown")'],
      ["implicit-completed", 'print("mismatched-args")'],
    ] as const) {
      await expect(
        s.agentWork.run({
          ownerUserId: s.f.userId,
          agentConnectionId: s.agent.id,
          operationKey: key,
          tool: "browser_use",
          input: { code },
          target: {
            grant: { kind: "browser-profile", profileId: profileB },
            name: "Profile B",
            device: null,
          },
          effect: "write",
          calls: `browser_use ${code}`,
          execute: executeSpy,
        }),
      ).rejects.toMatchObject({ code: "not_found", message: "Operation is unavailable." });
    }
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("folds profile liveness into the connection-standing read on connected profile receipt replay", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "receipt-statement-budget", {
      grant: granted,
    });
    const first = await s.call("browser_use", {
      ...script,
      operationKey: "budget-replay",
    });
    expect(first.isError).not.toBe(true);
    const operationId = (first.structuredContent as { operationId: string }).operationId;
    const capture = async (action: () => Promise<unknown>) => {
      const queries: string[] = [];
      const prototype: { query(...args: unknown[]): unknown } = pg.Client.prototype;
      const original = prototype.query;
      const spy = vi.spyOn(prototype, "query").mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const arg = args[0];
        queries.push(
          typeof arg === "string"
            ? arg
            : arg && typeof arg === "object" && "text" in arg && typeof arg.text === "string"
              ? arg.text
              : "<unknown>",
        );
        return Reflect.apply(original, this, args);
      });
      try {
        await action();
      } finally {
        spy.mockRestore();
      }
      return queries;
    };
    const byId = await capture(() => s.call("browser_use", { ...script, operationId }));
    const byKey = await capture(() =>
      s.call("browser_use", { ...script, operationKey: "budget-replay" }),
    );
    const standaloneProfileQuery = (sqlText: string) =>
      /from browser_profiles\s+where id =/su.test(sqlText) && !/agent_connections/su.test(sqlText);
    expect(
      byId.filter(standaloneProfileQuery),
      `byId total=${byId.length}, byKey total=${byKey.length}`,
    ).toHaveLength(0);
    expect(
      byKey.filter(standaloneProfileQuery),
      `byId total=${byId.length}, byKey total=${byKey.length}`,
    ).toHaveLength(0);
    // The last one reads the agent's access once more, as every answer does.
    expect(byId.length).toBe(6);
    expect(byKey.length).toBe(6);
  });

  it("records the cause a recheck read when the Disconnect reached the database before its stop", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "recheck-cause");
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const running = s.agentWork.run({
      ownerUserId: s.f.userId,
      agentConnectionId: s.agent.id,
      operationKey: "recheck-cause",
      tool: legacyOpen,
      input: { target: page(profile) },
      target: {
        grant: { kind: "browser-profile", profileId: profile },
        name: "Work",
        device: null,
      },
      effect: "write",
      calls: `tab_open ${JSON.stringify({ target: page(profile) })}`,
      execute: async ({ recheck }) => {
        entered.resolve();
        await gate.promise;
        await recheck();
        return {};
      },
    });
    await entered.promise;
    // The Disconnect commits; its stop has not reached this work when it checks again.
    await commands(storeFixture, s.f.userId).revoke(s.agent.id);
    gate.resolve();
    expect(await running).toMatchObject({
      status: "unknown",
      next: "The person disconnected this agent. Part of it may have happened. Check the current state before doing anything else.",
    });
    expect(
      await storeFixture.database
        .selectFrom("agentOperations")
        .select(["state", "ending"])
        .where("operationKey", "=", "recheck-cause")
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "unknown", ending: "disconnected" });
  });

  it("tells the agent's readers again when one of its operations ends, however it ends", async ({
    storeFixture,
  }) => {
    // An open agent view reads its activity again when the Home says its history changed
    // (`activity`); an operation that ended without that kept showing "Running…" to the person.
    const s = await setUp(storeFixture, "work-ending-published");
    const { database } = storeFixture;
    const activity = () =>
      s.told.findLast(({ connectionId }) => connectionId === s.agent.id)?.activity ?? 0;
    // The work ends only when the test says so, even after a Stop aborts it: what the person's
    // view last read is the agent as told before the operation's own row ends.
    const running = (operationKey: string) => {
      const entered = Promise.withResolvers<void>();
      const end = Promise.withResolvers<void>();
      const result = s.agentWork.run({
        ownerUserId: s.f.userId,
        agentConnectionId: s.agent.id,
        operationKey,
        tool: legacyOpen,
        input: { target: page(profile), operationKey },
        target: {
          grant: { kind: "browser-profile", profileId: profile },
          name: "Work",
          device: null,
        },
        effect: "write",
        calls: `tab_open ${operationKey}`,
        execute: async () => {
          entered.resolve();
          await end.promise;
        },
      });
      return { entered: entered.promise, end, result };
    };
    const endings: Record<
      string,
      {
        readonly before?: () => Promise<void>;
        readonly finish: (work: ReturnType<typeof running>) => void;
      }
    > = {
      completed: { finish: (work) => work.end.resolve() },
      failed: {
        finish: (work) =>
          work.end.reject(
            new OpensteerError({ code: "conflict", message: "The app was not there." }),
          ),
      },
      unknown: { finish: (work) => work.end.reject(new OperationOutcomeUnknown()) },
      stopped: {
        before: async () => {
          await s.agentWork.stop({ ownerUserId: s.f.userId, connectionId: s.agent.id });
        },
        // Work the Stop interrupted cannot say what it did.
        finish: (work) => work.end.reject(new OperationOutcomeUnknown()),
      },
    };
    const outcomes: Record<string, unknown> = {};
    for (const [ending, { before: first, finish }] of Object.entries(endings)) {
      const key = `ending-${ending}`;
      const work = running(key);
      await work.entered;
      await first?.();
      const before = activity();
      finish(work);
      await work.result.catch(() => undefined);
      const row = await database
        .selectFrom("agentOperations")
        .select(["outcome", "ending"])
        .where("operationKey", "=", key)
        .executeTakeFirstOrThrow();
      outcomes[ending] = {
        outcome: row.outcome,
        ending: row.ending,
        told: activity() > before,
      };
    }
    expect(outcomes).toEqual({
      completed: { outcome: "completed", ending: null, told: true },
      failed: { outcome: "failed", ending: null, told: true },
      unknown: { outcome: "unknown", ending: null, told: true },
      stopped: { outcome: "unknown", ending: "stopped", told: true },
    });
  });

  it("closes work using a withdrawn profile but keeps its operation outstanding until it returns", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const s = await setUp(storeFixture, "work-narrowed");
    const held = s.holdNext({ ignoreAbort: true });
    const execution = s.direct("withdrawn-in-flight").catch((error: unknown) => error);
    const stopped: string[] = [];
    const home = commands(storeFixture, s.f.userId, {
      stopper: {
        stop: async () => {},
        async stopDirectOperation(attempt) {
          stopped.push(attempt.id);
          await s.agentWork.stopDirectOperation(attempt.id);
        },
      },
      afterStop: (connectionId, reason) =>
        s.agentWork.closeConnection(
          AgentConnectionIdSchema.parse(connectionId),
          reason === "disconnect",
        ),
    });
    try {
      await Promise.race([
        held.started,
        execution.then(() => {
          throw new Error("Executor did not start");
        }),
      ]);
      await home.update(s.agent.id, { grant: { scope: "selected", tasks: false, resources: [] } });
      expect(home.failures).toEqual([]);
      expect(
        await database
          .selectFrom("agentWork")
          .select(["generation", "activeAt"])
          .where("connectionId", "=", s.agent.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ generation: 1, activeAt: null });
      const operation = await database
        .selectFrom("agentOperations")
        .select(["id", "state", "terminalEvidenceAt"])
        .where("connectionId", "=", s.agent.id)
        .executeTakeFirstOrThrow();
      expect(operation).toMatchObject({ state: "handed-off", terminalEvidenceAt: null });
      expect(stopped).toEqual([operation.id]);
    } finally {
      held.release();
      await execution;
    }
    await s.agentWork.drain();
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["state", "terminalEvidenceAt"])
        .where("connectionId", "=", s.agent.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "completed", terminalEvidenceAt: expect.any(Date) });
  });

  it("does not report an approved operation as refused before cleanup settles it", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const s = await setUp(storeFixture, "session-refused-before-cleanup", {
      accessMode: "approval-required",
      grant: {
        ...granted,
        resources: [...granted.resources, { kind: "browser-profile", profileId: other }],
      },
    });
    const args = { ...script, profileId: other };
    const pending = await s.ok("browser_use", args);
    expect(pending.status).toBe("pending");
    const requestId = pending.requestId as RequestId;
    const revision = await store.requests.revision(requestId);
    if (!revision) throw new Error("Missing Request revision");
    await s.agentWork.respond({
      requestId,
      expectedRevision: revision,
      resolvedBy: s.f.userId,
      response: { kind: "form", answers: { decision: ["allow"] } },
    });
    await new AgentConnectionStore(database).update(s.f.userId, {
      connectionId: s.agent.id,
      expectedRevision: 1,
      grant: granted,
    });
    const early = await s.call("browser_use", { ...args, operationId: pending.operationId });
    // Its target is outside the grant now: the operation reads exactly as one that does not
    // exist (rule 5), nothing of its row, and it is neither refused nor run by the read.
    expect(early).toEqual(
      await s.call("browser_use", { ...args, operationId: createId("agentOperation") }),
    );
    expect(early).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "not_found", message: hiddenTargetMessage } },
    });
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["state", "outcome"])
        .where("requestId", "=", requestId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "approved", outcome: null });
    expect(s.runBrowserScript).not.toHaveBeenCalled();
  });

  it("refuses an approved but unsent operation after narrowing keeps its work open", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const s = await setUp(storeFixture, "work-approved-unsent", {
      accessMode: "approval-required",
      grant: {
        ...granted,
        resources: [...granted.resources, { kind: "browser-profile", profileId: other }],
      },
    });
    const pending = await s.ok("browser_use", script);
    expect(pending.status).toBe("pending");
    const requestId = pending.requestId as RequestId;
    const revision = await store.requests.revision(requestId);
    if (!revision) throw new Error("Missing Request revision");
    await s.agentWork.respond({
      requestId,
      expectedRevision: revision,
      resolvedBy: s.f.userId,
      response: { kind: "form", answers: { decision: ["allow"] } },
    });
    const operation = () =>
      database
        .selectFrom("agentOperations")
        .select(["state", "outcome", "handedOffAt", "terminalEvidenceAt", "contactLostAt"])
        .where("requestId", "=", requestId)
        .executeTakeFirstOrThrow();
    expect(await operation()).toEqual({
      state: "approved",
      outcome: null,
      handedOffAt: null,
      terminalEvidenceAt: null,
      contactLostAt: null,
    });
    expect(await store.requests.get(requestId)).toMatchObject({ status: "fulfilled" });

    const stopDirectOperation = vi.fn(
      (attempt: { id: Parameters<AgentWorkService["stopDirectOperation"]>[0] }) =>
        s.agentWork.stopDirectOperation(attempt.id),
    );
    const home = commands(storeFixture, s.f.userId, {
      stopper: { stop: async () => {}, stopDirectOperation },
      afterStop: (connectionId, reason) =>
        s.agentWork.closeConnection(
          AgentConnectionIdSchema.parse(connectionId),
          reason === "disconnect",
        ),
    });
    await home.update(s.agent.id, { grant: granted });
    expect(home.failures).toEqual([]);
    expect(stopDirectOperation).not.toHaveBeenCalled();
    expect(await operation()).toEqual({
      state: "refused",
      outcome: "refused",
      handedOffAt: null,
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: null,
    });
    expect(await store.requests.get(requestId)).toMatchObject({ status: "fulfilled" });
    expect(
      await database
        .selectFrom("agentWork")
        .select(["generation", "activeAt"])
        .where("connectionId", "=", s.agent.id)
        .execute(),
    ).toEqual([{ generation: 1, activeAt: expect.any(Date) }]);
    expect(
      await database
        .selectFrom("agentConnections")
        .select("cleanupCompletedAt")
        .where("id", "=", s.agent.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ cleanupCompletedAt: expect.any(Date) });
    expect(
      await s.call("browser_use", { ...script, operationId: pending.operationId }),
    ).toMatchObject({
      isError: true,
      structuredContent: { operationId: pending.operationId, status: "refused" },
    });
    expect(s.runBrowserScript).not.toHaveBeenCalled();
  });

  it("stops only the old admission when the session still uses a granted profile", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-retained", {
      grant: {
        ...granted,
        resources: [...granted.resources, { kind: "browser-profile", profileId: other }],
      },
    });
    const gate = () => {
      const started = Promise.withResolvers<AbortSignal>();
      const release = Promise.withResolvers<void>();
      return { started, release };
    };
    const old = gate(),
      current = gate();
    const run = (operationKey: string, barrier: ReturnType<typeof gate>) =>
      s.agentWork.run({
        ownerUserId: s.f.userId,
        agentConnectionId: s.agent.id,
        operationKey,
        tool: legacyOpen,
        input: { target: page(profile) },
        target: {
          grant: { kind: "browser-profile", profileId: profile },
          name: "Work",
          device: null,
        },
        effect: "write",
        calls: "Open a tab in Work",
        execute: async ({ signal }) => {
          barrier.started.resolve(signal);
          await barrier.release.promise;
          signal.throwIfAborted();
          return {};
        },
      });
    const previous = run("retain-old", old);
    let newer: ReturnType<typeof run> | undefined;
    try {
      const oldSignal = await Promise.race([
        old.started.promise,
        previous.then(() => {
          throw new Error("Old operation did not start");
        }),
      ]);
      await new AgentConnectionStore(storeFixture.database).update(s.f.userId, {
        connectionId: s.agent.id,
        expectedRevision: 1,
        grant: granted,
      });
      newer = run("retain-new", current);
      const newSignal = await Promise.race([
        current.started.promise,
        newer.then(() => {
          throw new Error("New operation did not start");
        }),
      ]);
      const home = commands(storeFixture, s.f.userId, {
        stopper: {
          stop: async () => {},
          stopDirectOperation: (attempt, cleanup) =>
            s.agentWork.stopDirectOperation(attempt.id, connectionCleanupEnding(cleanup.reason)),
        },
        afterStop: (connectionId, _reason, cause) =>
          s.agentWork.closeConnection(
            AgentConnectionIdSchema.parse(connectionId),
            false,
            connectionCleanupEnding(cause),
          ),
      });
      await home.effects.driveCleanups();
      expect(home.failures).toEqual([]);
      expect(oldSignal.aborted).toBe(true);
      expect(newSignal.aborted).toBe(false);
      expect(
        await storeFixture.database
          .selectFrom("agentWork")
          .select(["generation", "activeAt"])
          .where("connectionId", "=", s.agent.id)
          .execute(),
      ).toEqual([{ generation: 1, activeAt: expect.any(Date) }]);
    } finally {
      old.release.resolve();
      current.release.resolve();
      await Promise.allSettled([previous, ...(newer ? [newer] : [])]);
    }
    await expect(previous).rejects.toBeInstanceOf(ToolBlockedError);
    await expect(previous).rejects.toMatchObject({
      message: "The person changed this agent's access.",
      blocked: {
        next: "Part of it may have happened. Check the current state before doing anything else.",
      },
      receipt: { status: "unknown", ending: "narrowed" },
    });
    await expect(newer).resolves.toMatchObject({ status: "completed" });
    expect(
      await storeFixture.database
        .selectFrom("agentOperations")
        .select([
          "operationKey",
          "grantRevision",
          "state",
          "outcome",
          "ending",
          "terminalEvidenceAt",
          "contactLostAt",
        ])
        .where("connectionId", "=", s.agent.id)
        .orderBy("grantRevision")
        .execute(),
    ).toEqual([
      {
        operationKey: "retain-old",
        grantRevision: 1,
        state: "unknown",
        outcome: "unknown",
        ending: "narrowed",
        terminalEvidenceAt: expect.any(Date),
        contactLostAt: expect.any(Date),
      },
      {
        operationKey: "retain-new",
        grantRevision: 2,
        state: "completed",
        outcome: "completed",
        ending: null,
        terminalEvidenceAt: expect.any(Date),
        contactLostAt: null,
      },
    ]);
  });

  it.for([
    { method: "Runtime.evaluate", reply: "lost", status: "unknown" },
    { method: "Accessibility.queryAXTree", reply: "lost", status: "failed" },
    { method: "Runtime.evaluate", reply: "unsent", status: "failed" },
    { method: "Runtime.evaluate", reply: "answered", status: "completed" },
    { method: "Runtime.evaluate", reply: "deadline", status: "unknown" },
  ] as const)(
    "records a hosted $method ($reply) as $status",
    async ({ method: command, reply, status }, { storeFixture }) => {
      const sent = reply !== "unsent";
      const schedule = vi.fn((_callback: () => void) => () => {});
      const s = await setUp(storeFixture, "hosted-disconnect");
      const expression = 'document.title = "Saved"';
      const parameters = command === "Runtime.evaluate" ? { expression } : {};
      let writes = 0;
      let title = "Before";
      const socket = new (class extends EventEmitter {
        readyState = 1;
        bufferedAmount = 0;
        terminate() {
          this.readyState = 3;
        }
        send(frame: string) {
          const { id, method, params } = JSON.parse(frame);
          if (method === command) {
            writes++;
            // The guest applies the edit, then drops the connection instead of answering.
            if (method === "Runtime.evaluate" && params.expression === expression) title = "Saved";
            queueMicrotask(() => {
              if (reply === "deadline") return schedule.mock.calls.at(-1)![0]();
              if (reply === "answered")
                this.emit(
                  "message",
                  JSON.stringify({ id, result: { result: { type: "string", value: title } } }),
                );
              this.emit("close");
            });
            return;
          }
          const result =
            method === "Opensteer.tabs"
              ? { tabs: [{ ...hostedPage("test"), targetId: "target" }] }
              : method === "Target.attachToTarget"
                ? { sessionId: "physical" }
                : {};
          queueMicrotask(() => this.emit("message", JSON.stringify({ id, result })));
        }
      })();
      const cdp = new HostedCdp({
        grant: async () => "ws://127.0.0.1/",
        authorize: async () => {},
        connect: () => socket as unknown as WebSocket,
        onEvent: () => {},
        targets: async () => {},
      });
      const openPage = async () => {
        const targetId = "target";
        const { sessionId } = (await cdp.request({
          method: "Target.attachToTarget",
          parameters: { targetId, flatten: true },
        })) as { sessionId: string };
        return { tabId: "tab", targetId, sessionId };
      };
      const repl = new BrowserReplService({
        clock: { now: Date.now, schedule },
        port: {
          listPages: async () => [],
          newPage: openPage,
          openPage,
          subscribe: () => () => {},
          command: async ({ sessionId }, method, params, _, { maxBytes, maxDepth, maxEntries }) => {
            if (!sent) socket.readyState = 3;
            return JSON.stringify(
              await cdp.request({
                method,
                sessionId,
                replyBudget: { maxBytes, maxDepth, maxEntries },
                ...(params ? { parameters: params } : {}),
              }),
            );
          },
        },
      });
      try {
        s.runBrowserScript.mockImplementation(({ code, signal, recheck }) =>
          repl.execute("hosted", code, signal, undefined, recheck),
        );
        const args = {
          profileId: profile,
          operationKey: "lost-hosted-reply",
          code: `const p = await openPage("tab"); print(await p.cdp(${JSON.stringify(command)}, ${JSON.stringify(parameters)}));`,
        };
        const first = await s.call("browser_use", args);
        const receipt = first.structuredContent as Record<string, unknown>;
        expect(receipt).toMatchObject({ status, operationId: expect.any(String) });
        if (reply === "answered") expect(JSON.stringify(first.content)).toContain("Saved");
        if (reply === "deadline")
          expect(receipt).toMatchObject({
            error: {
              code: "outcome-unknown",
              message: expect.stringContaining("may already have happened"),
            },
          });
        if (reply === "lost" && status === "unknown") {
          const message =
            "The connection broke while this ran. The action may have happened. Check the page before trying again.";
          expect(receipt).toMatchObject({
            error: { code: "outcome-unknown", message },
            next: agentOperationEndingSentence("contact-lost"),
          });
          expect(JSON.stringify(first.content)).toContain(message);
        }
        const replay = await s.call("browser_use", args);
        if (status === "completed")
          expect(replay.structuredContent).toMatchObject({
            status,
            operationId: receipt.operationId,
          });
        else
          expect(replay.structuredContent).toEqual({
            ...receipt,
            ...(status === "unknown" ? { ending: "contact-lost" } : {}),
          });
        expect(s.runBrowserScript).toHaveBeenCalledOnce();
        expect(writes).toBe(Number(sent));
        expect(title).toBe(sent && command === "Runtime.evaluate" ? "Saved" : "Before");
        const rows = await storeFixture.database
          .selectFrom("agentOperations")
          .select(["state", "outcome"])
          .where("connectionId", "=", s.agent.id)
          .where("operationKey", "=", args.operationKey)
          .execute();
        expect(rows).toEqual([{ state: status, outcome: status }]);
      } finally {
        cdp.close();
        await repl.close();
      }
    },
  );

  it("returns an unknown receipt for a lost reply without a Stop or authority refusal", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-lost-reply");
    s.runBrowserScript.mockRejectedValueOnce(new OperationOutcomeUnknown());
    const input = { ...script, operationKey: "lost-reply" };
    const receipt = await s.ok("browser_use", input);
    expect(receipt).toMatchObject({ status: "unknown", operationId: expect.any(String) });
    expect(await s.ok("browser_use", input)).toMatchObject({
      status: "unknown",
      operationId: receipt.operationId,
    });
    expect(s.runBrowserScript).toHaveBeenCalledOnce();
    const row = await storeFixture.database
      .selectFrom("agentOperations")
      .select(["state", "outcome"])
      .where("connectionId", "=", s.agent.id)
      .where("operationKey", "=", input.operationKey)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ state: "unknown", outcome: "unknown" });
  });

  it("says in the executor's own words what was lost, the same on every replay, and keeps an ending's sentence as it was", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-worded-unknown");
    const contactLost = agentOperationEndingWords["contact-lost"].next;
    const words =
      "No answer came back from call 2 of 2 (tools.notes.write), so it may have taken effect.";
    const operation = (operationKey: string, error: Error) =>
      ({
        ownerUserId: s.f.userId,
        agentConnectionId: s.agent.id,
        operationKey,
        tool: legacyOpen,
        input: { target: page(profile) },
        target: {
          grant: { kind: "browser-profile", profileId: profile },
          name: "Work",
          device: null,
        },
        effect: "write",
        calls: "Open a tab in Work",
        execute: vi.fn(async () => {
          throw error;
        }),
      }) as const;
    const stored = (operationKey: string) =>
      storeFixture.database
        .selectFrom("agentOperations")
        .select(["state", "ending", "resultSummary"])
        .where("connectionId", "=", s.agent.id)
        .where("operationKey", "=", operationKey)
        .executeTakeFirstOrThrow();
    const cases = [
      {
        key: "worded",
        error: new OperationOutcomeUnknown(words),
        next: `${words} ${contactLost}`,
        row: { state: "unknown", ending: null, resultSummary: { unknown: words } },
      },
      {
        // Bounded on the row, and the first answer says exactly what the row keeps.
        key: "long",
        error: new OperationOutcomeUnknown("x".repeat(2_000)),
        next: `${"x".repeat(500)} ${contactLost}`,
        row: { state: "unknown", ending: null, resultSummary: { unknown: "x".repeat(500) } },
      },
      {
        // A cause the Home knows keeps its own sentence, and no words are stored.
        key: "ending",
        error: new OperationOutcomeUnknown(agentOperationEndingSentence("tab-closed")),
        next: agentOperationEndingSentence("tab-closed"),
        row: { state: "unknown", ending: "tab-closed", resultSummary: null },
      },
      {
        key: "wordless",
        error: new OperationOutcomeUnknown(),
        next: agentOperationEndingSentence("contact-lost"),
        row: { state: "unknown", ending: null, resultSummary: null },
      },
    ] as const;
    for (const entry of cases) {
      const work = operation(entry.key, entry.error);
      const first = await s.agentWork.run(work);
      expect(first, entry.key).toEqual({
        status: "unknown",
        operationId: expect.any(String),
        next: entry.next,
      });
      expect(await stored(entry.key), entry.key).toEqual(entry.row);
      // The same key reads the same answer and runs nothing.
      expect(await s.agentWork.run(work), entry.key).toEqual(first);
      expect(work.execute, entry.key).toHaveBeenCalledOnce();
    }

    // Through the tool: the first answer, the replay by key and the replay by operation ID.
    s.runBrowserScript.mockRejectedValueOnce(new OperationOutcomeUnknown(words));
    const input = { ...script, operationKey: "worded-tool" };
    const receipt = await s.ok("browser_use", input);
    // (browser_use's first answer also names its profile; its replays never did.)
    const answer = {
      status: "unknown",
      operationId: receipt.operationId,
      next: `${words} ${contactLost}`,
    };
    expect(receipt).toMatchObject(answer);
    expect(await s.ok("browser_use", input)).toEqual(answer);
    expect(await s.ok("browser_use", { ...input, operationId: receipt.operationId })).toEqual(
      answer,
    );
    expect(s.runBrowserScript).toHaveBeenCalledOnce();
  });

  it("keeps a completed effect when its activity summary cannot be built", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "session-summary-error");
    const execute = vi.fn(async () => ({ confirmation: "done" }));
    const operation = {
      ownerUserId: s.f.userId,
      agentConnectionId: s.agent.id,
      operationKey: "summary-error",
      tool: legacyOpen,
      input: { target: page(profile) },
      target: {
        grant: { kind: "browser-profile", profileId: profile },
        name: "Work",
        device: null,
      },
      effect: "write",
      calls: "Open a tab in Work",
      execute,
      summarize: () => {
        throw new Error("Activity summary unavailable");
      },
    } as const;
    const receipt = await s.agentWork.run(operation);
    expect(receipt).toMatchObject({
      status: "completed",
      result: { confirmation: "done" },
      summary: null,
    });
    expect(await s.agentWork.run(operation)).toMatchObject({
      status: "completed",
      operationId: receipt.operationId,
      summary: null,
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("on Disconnect closes the agent's work, records an unknown outcome on the lost operation, and leaves a second agent working", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const s = await setUp(storeFixture, "session-disconnect");
    const second = await connection(store, s.url, {
      userId: s.f.userId,
      accessMode: "approval-required",
      grant: granted,
    });
    const theirs = await second.client.callTool({
      name: "browser_use",
      arguments: { ...script, operationKey: "theirs" },
    });
    expect(theirs.structuredContent).toMatchObject({ status: "pending" });
    const held = s.holdNext();
    // Settled whichever way it ends; Disconnect may end it before anything awaits it.
    const inFlight = s.direct("in-flight").then(
      () => null,
      () => null,
    );
    await held.started;
    const disconnect = commands(storeFixture, s.f.userId, {
      afterStop: (connectionId, reason) =>
        s.agentWork.closeConnection(
          AgentConnectionIdSchema.parse(connectionId),
          reason === "disconnect",
        ),
    });
    await disconnect.revoke(s.agent.id);
    // The executor saw its signal abort and could not confirm the effect. (Through MCP, the call
    // is answered with that result before the work closes: the case after "Stop" below.)
    await inFlight;
    await s.agentWork.drain();
    const operation = await database
      .selectFrom("agentOperations")
      .select(["state", "outcome"])
      .where("operationKey", "=", "in-flight")
      .executeTakeFirstOrThrow();
    expect(operation).toEqual({ state: "unknown", outcome: "unknown" });
    // Whether the connection reads Stopped, and what it records as uncertain, is the one
    // cleanup worker's decision over every attempt; the work's part ends here.
    expect(
      await database
        .selectFrom("agentWork")
        .select(["connectionId", "activeAt"])
        .orderBy("connectionId")
        .execute(),
    ).toEqual(
      [
        { connectionId: s.agent.id, activeAt: null },
        { connectionId: second.id, activeAt: expect.any(Date) },
      ].sort((a, b) => a.connectionId.localeCompare(b.connectionId)),
    );
    expect(
      await database
        .selectFrom("requests")
        .select("status")
        .where("id", "=", (theirs.structuredContent as { requestId: string }).requestId as never)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "pending" });
  });

  it("keeps a connection Stopping while an aborted executor still runs here, and Stopped once it returns", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "stopping-executor");
    const held = s.holdNext({ ignoreAbort: true });
    // Settled whichever way it ends; Disconnect may end it before anything awaits it.
    const inFlight = s.direct("slow").then(
      () => null,
      () => null,
    );
    await held.started;
    const disconnect = commands(storeFixture, s.f.userId, {
      stopper: {
        stop: async () => {},
        stopDirectOperation: (attempt) => s.agentWork.stopDirectOperation(attempt.id),
      },
      afterStop: (connectionId, reason) =>
        s.agentWork.closeConnection(
          AgentConnectionIdSchema.parse(connectionId),
          reason === "disconnect",
        ),
    });
    await disconnect.revoke(s.agent.id);
    const state = async () => (await disconnect.list()).find(({ id }) => id === s.agent.id)?.state;
    // The executor saw its signal abort but has not returned: the work may still be acting.
    expect(await state()).toBe("stopping");
    held.release();
    await inFlight;
    await s.agentWork.drain();
    await disconnect.effects.driveCleanups();
    expect(await state()).toBe("stopped");
    expect(
      await storeFixture.database
        .selectFrom("agentConnections")
        .select("lastActionUncertain")
        .where("id", "=", s.agent.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ lastActionUncertain: null });
  });

  it("keeps the cause of an action the person's Disconnect left unconfirmed, never calling it lost contact", async ({
    storeFixture,
  }) => {
    // Real Mac: Disconnect during a Safari script; the connection then read "Contact was lost
    // before this action confirmed it had ended." while the task said the person disconnected it.
    const s = await setUp(storeFixture, "disconnect-uncertain-cause");
    const held = s.holdNext();
    const inFlight = s.direct("cut-short").then(
      () => null,
      () => null,
    );
    await held.started;
    const disconnect = commands(storeFixture, s.f.userId, {
      stopper: {
        stop: async () => {},
        stopDirectOperation: (attempt) => s.agentWork.stopDirectOperation(attempt.id),
      },
      afterStop: (connectionId, reason) =>
        s.agentWork.closeConnection(
          AgentConnectionIdSchema.parse(connectionId),
          reason === "disconnect",
        ),
    });
    await disconnect.revoke(s.agent.id);
    await inFlight;
    await s.agentWork.drain();
    await disconnect.effects.driveCleanups();
    expect(
      await storeFixture.database
        .selectFrom("agentOperations")
        .select(["outcome", "ending"])
        .where("operationKey", "=", "cut-short")
        .executeTakeFirstOrThrow(),
    ).toEqual({ outcome: "unknown", ending: "disconnected" });
    const row = (await disconnect.list()).find(({ id }) => id === s.agent.id);
    expect(row?.lastActionUncertain).toBe(true);
    expect(row?.lastActionUncertainDetail).toMatchObject({ ending: "disconnected", reason: null });
  });

  it("settles a hand-off orphaned by a Home restart at once: Stopped, uncertain, and cleared by the person", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "orphaned-operation");
    const held = s.holdNext({ ignoreAbort: true });
    void s.direct("orphan").catch(() => null);
    await held.started;
    // The Home restarts: a new process has no executor for what the old one handed off.
    const restarted = new AgentWorkService({ store: storeFixture.store, holdMs: 0 });
    await restarted.start();
    restarted.shutdown();
    expect(
      await storeFixture.database
        .selectFrom("agentOperations")
        .select(["state", "outcome"])
        .where("operationKey", "=", "orphan")
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "unknown", outcome: "unknown" });
    const disconnect = commands(storeFixture, s.f.userId, {
      stopper: { stop: async () => {}, stopDirectOperation: async () => {} },
    });
    await disconnect.revoke(s.agent.id);
    const row = async () => (await disconnect.list()).find(({ id }) => id === s.agent.id);
    expect(await row()).toMatchObject({ state: "stopped" });
    expect(
      await storeFixture.database
        .selectFrom("agentConnections")
        .select("lastActionUncertain")
        .where("id", "=", s.agent.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      lastActionUncertain: { tool: "tab_open", target: "Work", taskId: null },
    });
    await disconnect.acknowledge(s.agent.id);
    expect(
      await storeFixture.database
        .selectFrom("agentConnections")
        .select("lastActionUncertain")
        .where("id", "=", s.agent.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ lastActionUncertain: null });
    held.release();
  });

  it("refuses every call while the person has the agent stopped, a repeat included, and lets it connect and list its tools", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    // With Everything, it is offered all it may ever be: its tasks', plugins' and commands' tools.
    const s = await setUp(storeFixture, "stopped-refuses-every-call", {
      grant: { scope: "everything" },
    });
    const done = await s.ok("browser_use", { ...script, operationKey: "before-stop" });
    expect(done.status).toBe("completed");
    const offered = (await s.agent.client.listTools()).tools.map(({ name }) => name);
    expect(offered).toEqual(
      expect.arrayContaining([
        "discover",
        "browser_use",
        "browser_connect",
        "computer_use",
        "plugin_call",
        "plugin_resume",
        "opensteer_commands",
        "opensteer_command",
        "opensteer_task_create",
        "opensteer_task_read",
        "opensteer_task_send",
      ]),
    );
    const stop = () => s.agentWork.stop({ ownerUserId: s.f.userId, connectionId: s.agent.id });
    const resume = () => s.agentWork.resume({ ownerUserId: s.f.userId, connectionId: s.agent.id });
    expect(await stop()).toMatchObject({ stopped: true });
    // A second Stop changes nothing.
    expect(await stop()).toMatchObject({ stopped: false });
    // Every tool it is offered: the Stop is read before anything of the call is, its input
    // included.
    const codes = Object.fromEntries(
      await Promise.all(
        offered.map(async (name) => {
          const result = await s.call(name, {});
          const { error } = (result.structuredContent ?? {}) as { error?: { code?: string } };
          return [name, error?.code ?? JSON.stringify(result.content)] as const;
        }),
      ),
    );
    expect(codes).toEqual(Object.fromEntries(offered.map((name) => [name, "stopped_by_person"])));
    expect(offered.filter((name) => !agentTools.some((tool) => tool.name === name))).toEqual([
      "discover",
    ]);
    const refused = {
      isError: true,
      structuredContent: { error: { code: "stopped_by_person", message: agentStoppedMessage } },
    };
    // A repeat of a finished call reads nothing of its receipt, by its key or by its ID.
    expect(await s.call("browser_use", { ...script, operationKey: "before-stop" })).toMatchObject(
      refused,
    );
    expect(await s.call("browser_use", { ...script, operationId: done.operationId })).toMatchObject(
      refused,
    );
    // It can still connect and read its tools, so it can tell the person why it waits.
    const again = new Client({ name: "connected-agent", version: "1" });
    clients.push(again);
    await again.connect(
      new StreamableHTTPClientTransport(s.url, {
        requestInit: { headers: { Authorization: `Bearer ${s.agent.token}` } },
      }) as unknown as Transport,
      { timeout: 5000 },
    );
    expect((await again.listTools()).tools.map(({ name }) => name)).toEqual(offered);
    expect(s.runBrowserScript).toHaveBeenCalledOnce();

    expect(await resume()).toEqual({ resumed: true });
    expect(await resume()).toEqual({ resumed: false });
    // The Stop closed its work: its next call opens the next generation.
    expect(await s.ok("browser_use", { ...script, operationKey: "after-resume" })).toMatchObject({
      status: "completed",
    });
    expect(
      await database
        .selectFrom("agentWork")
        .select("generation")
        .select((eb) => eb("activeAt", "is not", null).as("open"))
        .where("connectionId", "=", s.agent.id)
        .execute(),
    ).toEqual([{ generation: 2, open: true }]);
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["operationKey", "generation"])
        .where("connectionId", "=", s.agent.id)
        .orderBy("createdAt")
        .execute(),
    ).toEqual([
      { operationKey: "before-stop", generation: 1 },
      { operationKey: "after-resume", generation: 2 },
    ]);
  });

  it("never runs an operation its admission handed off after the person's Stop", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const s = await setUp(storeFixture, "stop-races-admissions");
    await s.direct("opens-work");
    const entered: string[] = [];
    // Each runs until it is aborted: one handed off past the Stop's abort would never settle.
    const racing = Array.from({ length: 12 }, (_, index) => {
      const operationKey = `racing-${index}`;
      return s.agentWork
        .run({
          ownerUserId: s.f.userId,
          agentConnectionId: s.agent.id,
          operationKey,
          tool: legacyOpen,
          input: { target: page(profile), operationKey },
          target: {
            grant: { kind: "browser-profile", profileId: profile },
            name: "Work",
            device: null,
          },
          effect: "write",
          calls: `tab_open ${operationKey}`,
          execute: ({ signal }) => {
            entered.push(operationKey);
            return new Promise<never>((_, reject) => {
              const aborted = () => reject(new OperationOutcomeUnknown());
              if (signal.aborted) aborted();
              else signal.addEventListener("abort", aborted, { once: true });
            });
          },
        })
        .then(
          () => "completed",
          () => "ended",
        );
    });
    // The Stop lands while the rest are still being admitted, however slowly the first is.
    await vi.waitFor(() => expect(entered.length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(await s.agentWork.stop({ ownerUserId: s.f.userId, connectionId: s.agent.id })).toEqual({
      stopped: true,
      stoppedAt: expect.any(Date),
      connectionIds: [s.agent.id],
    });
    expect(
      await withTimeout(Promise.all(racing), 10_000, {
        timeoutError: () => new Error("An operation runs on past the person's Stop."),
      }),
    ).toEqual(racing.map(() => "ended"));
    await s.agentWork.drain();
    const rows = await database
      .selectFrom("agentOperations")
      .select(["operationKey", "state", "handedOffAt", "ending"])
      .where("connectionId", "=", s.agent.id)
      .where("operationKey", "like", "racing-%")
      .execute();
    // Each one handed off ran, and the Stop ended it; none was handed off without running.
    expect(
      rows
        .filter(({ handedOffAt }) => handedOffAt !== null)
        .map(({ operationKey }) => operationKey)
        .sort(),
    ).toEqual([...entered].sort());
    for (const row of rows)
      if (row.handedOffAt)
        expect(row, row.operationKey).toMatchObject({ state: "unknown", ending: "stopped" });
      else expect(row.state, row.operationKey).not.toBe("handed-off");
  });

  it("sweeps tasks and resumes while a device has not answered the old close", async ({
    storeFixture,
  }) => {
    const device = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const closeForAgent = vi.fn(() => {
      closing.resolve();
      return device.promise;
    });
    const s = await setUp(storeFixture, "device-close", {
      closeBinding: (binding) =>
        endAgentWorkComputers(binding, {
          computerUse: { closeForAgent },
          devices: { endAgentComputerWork: async () => {} },
        }),
    });
    const owner = { ownerUserId: s.f.userId, connectionId: s.agent.id };
    await s.direct("before-stop");
    const sweep = vi.fn(async () => {});
    const stop = s.agentWork.stop({ ...owner, sweep });
    await closing.promise;
    const resume = s.agentWork.resume(owner);
    const next = s.holdNext();
    try {
      await withTimeout(resume, 5000, {
        timeoutError: () => new Error("Resume waited for the device"),
      });
      expect(sweep).toHaveBeenCalledOnce();
      const working = s.direct("after-resume");
      await next.started;
      device.resolve();
      await stop;
      expect(closeForAgent).toHaveBeenCalledExactlyOnceWith(
        agentWorkComputerKey(agentWorkBinding(s.agent.id, 1)),
        s.agent.id,
      );
      expect(s.agentWork.liveWork.current(s.f.userId)).toMatchObject([{ acting: true }]);
      next.release();
      expect(await working).toMatchObject({ status: "completed" });
    } finally {
      device.resolve();
      next.release();
      await Promise.all([stop, resume]);
    }
  });

  it("cuts off what the agent does itself before it goes through its tasks", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "stop-at-once");
    const held = s.holdNext();
    const working = s.direct("clicking");
    await held.started;
    const tasks = Promise.withResolvers<void>();
    const stop = s.agentWork.stop({
      ownerUserId: s.f.userId,
      connectionId: s.agent.id,
      sweep: () => tasks.promise,
    });
    try {
      // The tasks are still being gone through.
      await expect(
        withTimeout(working, 5000, {
          timeoutError: () => new Error("Its own work went on while its tasks were ended"),
        }),
      ).rejects.toThrow("The person stopped this work.");
    } finally {
      tasks.resolve();
      held.release();
      await stop;
    }
  });

  it("refuses a late frame of a closed generation and never lets it land in the next", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "late-frames");
    await s.direct("first");
    const first = agentWorkBinding(s.agent.id, 1);
    const second = agentWorkBinding(s.agent.id, 2);
    const tab = "tab_late" as TabId;
    await s.agentWork.stop({ ownerUserId: s.f.userId, connectionId: s.agent.id });
    // Closed: a raw connection of the generation the Stop ended is refused.
    expect(s.agentWork.connectionOpened(first, null, "session")).toBeUndefined();
    await s.agentWork.resume({ ownerUserId: s.f.userId, connectionId: s.agent.id });
    await s.direct("second");
    // The frames of the generation before still arrive: none counts in this one.
    s.agentWork.liveWork.note(first, tab);
    expect(s.agentWork.connectionOpened(first, null, "session")).toBeUndefined();
    expect(s.agentWork.liveWork.current(s.f.userId)).toMatchObject([
      { connectionId: s.agent.id, connections: 0, place: null },
    ]);
    // Its own generation's frames do.
    s.agentWork.liveWork.note(second, tab);
    const connection = s.agentWork.connectionOpened(second, null, "session");
    expect(connection).toBeDefined();
    expect(s.agentWork.liveWork.current(s.f.userId)).toMatchObject([
      { connectionId: s.agent.id, connections: 1, place: { kind: "tab", tabId: tab } },
    ]);
    connection!.release();
  });

  it("opens one next generation for twenty calls that arrive together on closed work", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const s = await setUp(storeFixture, "parallel-first-calls");
    await s.direct("first");
    await s.agentWork.endIdle(Date.now() + agentWorkIdleMs + 60_000);
    const work = () =>
      database
        .selectFrom("agentWork")
        .select("generation")
        .select((eb) => eb("activeAt", "is not", null).as("open"))
        .where("connectionId", "=", s.agent.id)
        .execute();
    expect(await work()).toEqual([{ generation: 1, open: false }]);
    const answers = await withTimeout(
      Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          s.ok("browser_use", { ...script, operationKey: `parallel-${index}` }),
        ),
      ),
      20_000,
      { timeoutError: () => new Error("Calls on closed work wait on one another.") },
    );
    expect(answers.map(({ status }) => status)).toEqual(answers.map(() => "completed"));
    expect(await work()).toEqual([{ generation: 2, open: true }]);
    expect(
      new Set(
        (
          await database
            .selectFrom("agentOperations")
            .select("generation")
            .where("connectionId", "=", s.agent.id)
            .where("operationKey", "like", "parallel-%")
            .execute()
        ).map(({ generation }) => generation),
      ),
    ).toEqual(new Set([2]));
  });

  it("answers a waiting call after access narrows or stops with not_found or stopped_by_person across both race winners", async ({
    storeFixture,
  }) => {
    const both: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "browser-profile", profileId: profile },
        { kind: "browser-profile", profileId: other },
      ],
    };
    const otherOnly: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: other }],
    };
    const enterWait = async (
      s: Awaited<ReturnType<typeof setUp>>,
      tool: string,
      args: Record<string, unknown>,
      operationKey: string,
    ) => {
      const pending = z
        .object({
          status: z.literal("pending"),
          operationId: AgentOperationIdSchema,
          requestId: RequestIdSchema,
        })
        .parse(await s.ok(tool, { ...args, operationKey }));
      const entered = Promise.withResolvers<void>();
      const getRequest = storeFixture.store.requests.get.bind(storeFixture.store.requests);
      const spy = vi.spyOn(storeFixture.store.requests, "get").mockImplementation(async (id) => {
        const result = await getRequest(id);
        if (id === pending.requestId) {
          spy.mockRestore();
          entered.resolve();
        }
        return result;
      });
      const waiting = s.call(tool, { ...args, operationId: pending.operationId });
      await withTimeout(entered.promise, 5_000, {
        timeoutError: () => new Error("Resumed call did not enter agentWork.#wait"),
      });
      return { ...pending, waiting };
    };

    // Baseline: a target that never existed fails immediately with fixed not_found.
    const probe = await setUp(storeFixture, "wait-race-probe", {
      accessMode: "approval-required",
      grant: both,
    });
    const neverExisted = await probe.call("browser_use", {
      profileId: createId("browserProfile"),
      code: script.code,
    });
    expect(neverExisted).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "not_found", message: hiddenTargetMessage, next: null },
      },
    });

    // Race winner A: closeObsoleteAgentOperationRequests wakes agentWork.#wait() first (refused).
    const raceA = await setUp(storeFixture, "wait-race-a", {
      accessMode: "approval-required",
      holdMs: 25_000,
      grant: both,
    });
    const waitA = await enterWait(raceA, "browser_use", script, "wait-race-a");
    await save(storeFixture, raceA, { grant: otherOnly });
    raceA.agentWork.requestClosed(waitA.requestId);
    const resultA = await waitA.waiting;
    expect(resultA).toEqual(neverExisted);
    expect(JSON.stringify(resultA)).not.toContain(waitA.operationId);

    // Race winner B: session #retire aborts call.stop first while waiting in agentWork.#wait().
    const raceB = await setUp(storeFixture, "wait-race-b", {
      accessMode: "approval-required",
      holdMs: 25_000,
      grant: both,
    });
    const waitB = await enterWait(raceB, "browser_use", script, "wait-race-b");
    await commands(storeFixture, raceB.f.userId).update(raceB.agent.id, { grant: otherOnly });
    const resultB = await waitB.waiting;
    expect(resultB).toEqual(neverExisted);
    expect(JSON.stringify(resultB)).not.toContain(waitB.operationId);

    // Control: mode lowers while the target stays in the grant -> refused with operationId.
    const keptWait = await setUp(storeFixture, "wait-race-kept", {
      accessMode: "auto",
      holdMs: 25_000,
      grant: both,
    });
    const waitKept = await enterWait(keptWait, "browser_use", script, "wait-race-kept");
    await save(storeFixture, keptWait, { accessMode: "approval-required" });
    keptWait.agentWork.requestClosed(waitKept.requestId);
    const resultKept = await waitKept.waiting;
    expect(resultKept).toMatchObject({
      isError: true,
      structuredContent: {
        status: "refused",
        operationId: waitKept.operationId,
        error: { code: "access_changed" },
      },
    });

    // Stopped while waiting after a grant change that keeps its own target: stopped, never pending
    // or Call again, and never not_found.
    const stoppedWait = await setUp(storeFixture, "wait-race-stopped", {
      accessMode: "approval-required",
      holdMs: 25_000,
      grant: both,
    });
    const waitStopped = await enterWait(stoppedWait, "browser_use", script, "wait-race-stopped");
    await save(storeFixture, stoppedWait, { grant: granted });
    await stoppedWait.agentWork.stop({
      ownerUserId: stoppedWait.f.userId,
      connectionId: stoppedWait.agent.id,
    });
    stoppedWait.agentWork.requestClosed(waitStopped.requestId);
    const resultStopped = await waitStopped.waiting;
    expect(resultStopped).toMatchObject({
      isError: true,
      structuredContent: {
        status: "refused",
        operationId: waitStopped.operationId,
        error: { code: "stopped_by_person", message: agentStoppedMessage, next: null },
      },
    });
    expect(JSON.stringify(resultStopped)).not.toContain("Call again");

    // Post-return pending receipt window when grant changed (target kept) + Stop: still stopped.
    const stoppedPending = await setUp(storeFixture, "pending-window-stopped", {
      accessMode: "approval-required",
      grant: both,
    });
    const run = stoppedPending.agentWork.run.bind(stoppedPending.agentWork);
    let stoppedPendingId = "";
    vi.spyOn(stoppedPending.agentWork, "run").mockImplementationOnce(async (operation) => {
      const outcome = await run(operation);
      stoppedPendingId = outcome.operationId;
      await save(storeFixture, stoppedPending, { grant: granted });
      await stoppedPending.agentWork.stop({
        ownerUserId: stoppedPending.f.userId,
        connectionId: stoppedPending.agent.id,
      });
      return outcome;
    });
    const resultStoppedPending = await stoppedPending.call("browser_use", {
      ...script,
      operationKey: "pending-window-stopped",
    });
    expect(resultStoppedPending).toMatchObject({
      isError: true,
      structuredContent: {
        status: "refused",
        operationId: stoppedPendingId,
        error: { code: "stopped_by_person", message: agentStoppedMessage, next: null },
      },
    });
    expect(JSON.stringify(resultStoppedPending)).not.toContain("Call again");
  });

  it("treats narrowed write access, removed plugin tools, and ungranted access-ask placeholders as not_found", async ({
    storeFixture,
  }) => {
    const calendarTarget = {
      kind: "plugin" as const,
      target: { kind: "installed" as const, pluginId: "calendar" },
    };
    const pluginGrant = (access: "read" | "read-write", tools?: readonly string[]): AgentGrant => ({
      scope: "selected",
      tasks: false,
      resources: [
        { ...calendarTarget, access, ...(tools ? { tools: [...tools] } : {}) },
        { kind: "browser-profile", profileId: other },
      ],
    });
    const callArgs = { calls: [{ path: "tools.calendar.create_event", input: {} }] };
    const enterPluginWait = async (s: Awaited<ReturnType<typeof setUp>>, operationKey: string) => {
      const pending = z
        .object({
          status: z.literal("pending"),
          operationId: AgentOperationIdSchema,
          requestId: RequestIdSchema,
        })
        .parse(await s.ok("plugin_call", { ...callArgs, operationKey }));
      const entered = Promise.withResolvers<void>();
      const getRequest = storeFixture.store.requests.get.bind(storeFixture.store.requests);
      const spy = vi.spyOn(storeFixture.store.requests, "get").mockImplementation(async (id) => {
        const result = await getRequest(id);
        if (id === pending.requestId) {
          spy.mockRestore();
          entered.resolve();
        }
        return result;
      });
      const waiting = s.call("plugin_call", { ...callArgs, operationId: pending.operationId });
      await withTimeout(entered.promise, 5_000, {
        timeoutError: () => new Error("Resumed plugin_call did not enter agentWork.#wait"),
      });
      return { ...pending, waiting };
    };
    const pluginHandler = (agentWork: AgentWorkService) =>
      ({
        handlers: () => ({
          plugin_call: async (call: {
            caller: { userId: string; connectionId: string };
            input: unknown;
            operationKey: string;
            hold?: false;
          }) =>
            directResult(
              await agentWork.run({
                ownerUserId: call.caller.userId as never,
                agentConnectionId: call.caller.connectionId as never,
                operationKey: call.operationKey,
                tool: "plugin_call",
                input: call.input,
                target: { grant: calendarTarget, name: "Calendar", device: null },
                effect: "write",
                ...(call.hold === false ? { hold: false as const } : {}),
                calls: JSON.stringify(callArgs),
                execute: async () => ({ results: [] }),
              }),
            ),
        }),
      }) as never;

    // 1. Plugin write operation waiting while grant narrows from read-write to read.
    const writeNarrow = await setUp(storeFixture, "plugin-write-narrow", {
      accessMode: "approval-required",
      holdMs: 25_000,
      grant: pluginGrant("read-write"),
      plugins: pluginHandler,
    });
    const writeWait = await enterPluginWait(writeNarrow, "plugin-write-narrow");
    await save(storeFixture, writeNarrow, { grant: pluginGrant("read") });
    writeNarrow.agentWork.requestClosed(writeWait.requestId);
    const writeResult = await writeWait.waiting;
    expect(writeResult).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "not_found", message: hiddenTargetMessage, next: null },
      },
    });
    expect(JSON.stringify(writeResult)).not.toContain(writeWait.operationId);

    // 2. Plugin single-tool operation waiting while tool is removed from row.tools.
    const toolNarrow = await setUp(storeFixture, "plugin-tool-narrow", {
      accessMode: "approval-required",
      holdMs: 25_000,
      grant: pluginGrant("read-write", ["list_events", "create_event"]),
      plugins: pluginHandler,
    });
    const toolWait = await enterPluginWait(toolNarrow, "plugin-tool-narrow");
    await save(storeFixture, toolNarrow, { grant: pluginGrant("read-write", ["list_events"]) });
    toolNarrow.agentWork.requestClosed(toolWait.requestId);
    const toolResult = await toolWait.waiting;
    expect(toolResult).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "not_found", message: hiddenTargetMessage, next: null },
      },
    });
    expect(JSON.stringify(toolResult)).not.toContain(toolWait.operationId);

    // 3. AccessAsk.direct placeholder (`target.grant.kind === "device"`) when underlying plugin
    //    stays in the grant (control -> pending) vs leaves the grant (narrowed -> not_found).
    let placeholderOpId = "";
    let nextPlaceholderGrant: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [{ ...calendarTarget, access: "read-write" }],
    };
    const accessAskCase = await setUp(storeFixture, "access-ask-placeholder", {
      accessMode: "approval-required",
      grant: pluginGrant("read-write"),
      plugins: () =>
        ({
          handlers: () => ({
            plugin_call: async (call: {
              caller: {
                userId: string;
                connectionId: string;
                grantRevision: number;
                accessMode: ThreadAccessMode;
              };
              input: unknown;
              operationKey: string;
            }) => {
              const createdRequest = await storeFixture.store.requests.create({
                callId: `access:${call.operationKey}`,
                kind: "person.question",
                mode: "durable",
                originatingConnectionId: call.caller.connectionId as never,
                originatingThreadId: null,
                requestedBy: call.caller.userId as never,
                requiredActor: "owner",
                payload: { kind: "person.question" },
                presentation: {
                  kind: "choice",
                  title: "Allow Calendar",
                  options: [{ id: "allow", label: "Allow", hint: "allow-once" }],
                },
              });
              const commandPart = {
                type: "access.set",
                family: "access",
                face: "approve",
                summary: "Allow Calendar",
                gives: null,
                command: {
                  change: {
                    kind: "plugin",
                    pluginId: "calendar",
                    source: { kind: "plugin" },
                    rule: "allow",
                  },
                },
                secretPaths: [],
                governs: { kind: "plugin", id: "calendar" },
                askKey: (call.operationKey.endsWith("kept") ? "a" : "c").repeat(64),
                argumentsDigest: "b".repeat(64),
                proposer: {
                  kind: "connection",
                  name: "Test agent",
                  taskTitle: null,
                  key: `connection:${call.caller.connectionId}`,
                  connectionId: call.caller.connectionId,
                  grantRevision: call.caller.grantRevision,
                },
                agentReason: null,
                editor: null,
              };
              await storeFixture.database
                .updateTable("requests")
                .set({ command: sql`${JSON.stringify(commandPart)}::jsonb` as never })
                .where("id", "=", createdRequest.request.id)
                .execute();
              const { generation } = await openAgentWork(storeFixture.database, {
                userId: call.caller.userId as never,
                connectionId: call.caller.connectionId as never,
              });
              const { operation } = await admitAgentOperation(storeFixture.database, {
                userId: call.caller.userId as never,
                agentConnectionId: call.caller.connectionId as never,
                generation,
                operationKey: call.operationKey,
                tool: "plugin_call",
                argumentDigest: operationArgumentDigest("plugin_call", call.input),
                target: { grant: { kind: "device" }, name: "Access", device: null },
                targetGeneration: null,
                accessRequestId: createdRequest.request.id,
                grantRevision: call.caller.grantRevision,
                mode: call.caller.accessMode,
                effect: "read",
                calls: "",
                agentReason: null,
              });
              placeholderOpId = operation.id;
              await save(storeFixture, accessAskCase, { grant: nextPlaceholderGrant });
              return {
                operationId: operation.id,
                requestId: createdRequest.request.id,
                status: "pending" as const,
                next: "Waiting for approval. Repeat this call with operationId after approval.",
              };
            },
          }),
        }) as never,
    });
    const now = new Date();
    const pluginSource = JSON.stringify({ kind: "app", computerId: accessAskCase.f.runnerId });
    await storeFixture.database
      .insertInto("plugins")
      .values({
        id: "calendar",
        ownerId: accessAskCase.f.userId,
        source: sql`${pluginSource}::jsonb`,
        namespace: null,
        description: null,
        activeVersion: null,
        activeVersionBase: null,
        originConnectionId: null,
        name: "Calendar",
        createdAt: now,
        updatedAt: now,
        threadId: null,
        runId: null,
        creationKey: null,
        latestVersion: 1,
      } as never)
      .execute();
    const placeholderKept = await accessAskCase.call("plugin_call", {
      ...callArgs,
      operationKey: "access-ask-placeholder-kept",
    });
    expect(placeholderOpId, JSON.stringify(placeholderKept)).not.toBe("");
    expect(placeholderKept.isError).not.toBe(true);
    expect(placeholderKept.structuredContent).toEqual({
      status: "pending",
      operationId: placeholderOpId,
      next: "The person changed this agent's access. Call again with this operationId; it now answers under the changed access.",
    });

    placeholderOpId = "";
    nextPlaceholderGrant = {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: other }],
    };
    const placeholderResult = await accessAskCase.call("plugin_call", {
      ...callArgs,
      operationKey: "access-ask-placeholder",
    });
    expect(placeholderOpId).not.toBe("");
    expect(placeholderResult).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "not_found", message: hiddenTargetMessage, next: null },
      },
    });
    expect(JSON.stringify(placeholderResult)).not.toContain(placeholderOpId);
  });
});
