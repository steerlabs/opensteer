import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  AgentConnectionIdSchema,
  BrowserSessionIdSchema,
  DeviceIdSchema,
  OpensteerError,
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
} from "@opensteer/core";
import { agentTools } from "@opensteer/agent-tools";
import { connectedAgentsNow, operationRow } from "@opensteer/client/host";
import {
  AgentConnectionStore,
  BrowserPoolAdmissionClosed,
  NotificationStore,
  installBrowserPoolSlot,
  agentOperationRequestLifetimeMs,
  agentStoppedMessage,
  agentWorkBinding,
  listAgentOperations,
  needsYouPage,
  readBrowserPoolSlot,
} from "@opensteer/database";
import { createStoreFixture, describeStore } from "@opensteer/database/test-support/store";
import { expect, vi } from "vitest";
import pg from "pg";
import { sql } from "kysely";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { withDatabaseOperationSignal } from "@opensteer/database";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { HostedCdp } from "../browser/hosted-cdp.js";
import { page as hostedPage } from "../browser/hosted-browser.test-support.js";
import { NotificationDispatcher } from "../notifications/notification-dispatcher.js";
import { BrowserReplService } from "../browser-use/browser-repl-service.js";
import { BrowserPoolGate } from "../browser/browser-pool-gate.js";
import {
  browserConnectCompletedNext,
  BrowserScriptConfinement,
  BrowserToolHandlers,
  type BrowserToolPorts,
} from "../mcp/handlers/browser.js";
import { TabToolHandlers } from "../mcp/handlers/tabs.js";
import { CommandTools } from "../mcp/handlers/commands.js";
import { createConnectionRpcHandlers } from "../mcp/connections/connection-routes.js";
import {
  clients,
  commands,
  connection,
  errorText,
  serveMcp,
  lastService,
} from "../mcp/connection-caller.test-support.js";
import type { TabServicePort } from "../tabs/ports.js";
import {
  AgentWorkService,
  OperationOutcomeUnknown,
  connectionCleanupEnding,
} from "./agent-work-service.js";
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
const script = { profileId: profile, code: 'print("done")' };

/** Backends transitively blocked on `blockerPid` (PostgreSQL queues a 2nd row updater on the 1st). */
async function blockedBehind(database: Fixture["database"], blockerPid: number): Promise<number> {
  return Number(
    (
      await sql<{ count: string }>`
        with recursive blocked(pid) as (
          select pid from pg_stat_activity
          where datname = current_database()
            and wait_event_type = 'Lock'
            and ${blockerPid} = any(pg_blocking_pids(pid))
          union
          select a.pid from pg_stat_activity a
          join blocked b on b.pid = any(pg_blocking_pids(a.pid))
          where a.datname = current_database()
            and a.wait_event_type = 'Lock'
        )
        select count(*)::text as count from blocked
      `.execute(database)
    ).rows[0]?.count ?? 0,
  );
}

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
    readonly holdMs?: number;
    readonly grant?: AgentGrant;
    readonly run?: Awaited<ReturnType<Fixture["startRunFixture"]>>;
    readonly browserConnect?: Pick<BrowserToolPorts, "issueTicket"> &
      Pick<BrowserToolPorts["tabs"], "open" | "bindBrowserScript">;
    readonly pooledBrowser?: BrowserToolPorts["pooledBrowser"];
    readonly profiles?: BrowserToolPorts["profiles"];
    readonly commands?: CommandTools;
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
    authorizeShow: unexpectedTabOperation,
    authorizeBind: unexpectedTabOperation,
    pluginsChanged: unexpectedTabOperation,
  };
  const home = { runnerId: createId("runner"), name: "Mac" };
  const url = await serveMcp(storeFixture, {
    ...(options.commands ? { commands: options.commands } : {}),
    ...(options.discoverSources ? { discoverSources: options.discoverSources } : {}),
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
      ...(options.pooledBrowser ? { pooledBrowser: options.pooledBrowser } : {}),
      origin: new URL("https://home.example.test"),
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
      tool: "tab_open",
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

describeStore("a connected agent's direct work", (it) => {
  for (const cut of [
    "Stop",
    "Disconnect",
    "grant cut",
    "no cut",
    "refused before any send",
  ] as const) {
    it(`keeps an approved pooled script outside hand-off during wake with ${cut}`, async ({
      storeFixture,
    }) => {
      const { database, store } = storeFixture;
      const f = await storeFixture.startRunFixture(`approved-pool-${cut}`);
      const identity = {
        runnerId: f.runnerId,
        runtimeId: "pooled-browser",
        slotId: "slot",
        instanceId: randomUUID(),
        term: 1,
        epoch: 1,
      };
      const releaseWake = Promise.withResolvers<void>();
      const wakeStarted = Promise.withResolvers<void>();
      const waking = Promise.withResolvers<void>();
      const reserveCancelled = Promise.withResolvers<void>();
      const read = () => readBrowserPoolSlot(database, identity.runnerId);
      await installBrowserPoolSlot(database, identity);
      // The loop's facts without the slot row: only the gate holds work back. Demand on the
      // parked browser starts one wake, as the loop would.
      const gate = new BrowserPoolGate();
      gate.set({ recovered: true, away: "parked", hold: null });
      let woke = false;
      gate.onChange = () => {
        if (woke || gate.away !== "parked" || !gate.demand) return;
        woke = true;
        gate.set({ away: "waking" });
        wakeStarted.resolve();
        void releaseWake.promise
          .then(() => gate.set({ away: null }))
          .finally(() => waking.resolve());
      };
      const s = await setUp(storeFixture, `approved-pool-${cut}`, {
        run: f,
        accessMode: "approval-required",
        grant: {
          ...granted,
          resources: [...granted.resources, { kind: "browser-profile", profileId: other }],
        },
        pooledBrowser: () => ({
          identity: () => identity,
          pageDocument: () => undefined,
          reserve: async (signal) => {
            try {
              return await gate.reserve(signal);
            } finally {
              if (signal.aborted) reserveCancelled.resolve();
            }
          },
        }),
      });
      s.runBrowserScript.mockImplementation(async ({ browserSend }) => {
        expect(browserSend?.target).toEqual(identity);
        // The send-side check refuses after hand-off and before any command left the Home.
        if (cut === "refused before any send")
          throw new OperationOutcomeUnknown(
            "The connected agent's access changed during this work.",
          );
        await browserSend!.recheck();
        browserSend!.submitted();
        browserSend!.acknowledged();
        return { content: [{ type: "text", text: "done" }] };
      });
      const pending = await s.ok("browser_use", script);
      expect(pending.status).toBe("pending");
      const requestId = pending.requestId as RequestId;
      const revision = (await store.requests.revision(requestId))!;
      await s.agentWork.respond({
        requestId,
        expectedRevision: revision,
        resolvedBy: f.userId,
        response: { kind: "form", answers: { decision: ["allow"] } },
      });
      const operation = () =>
        database
          .selectFrom("agentOperations")
          .selectAll()
          .where("requestId", "=", requestId)
          .executeTakeFirstOrThrow();
      expect(await operation()).toMatchObject({ state: "approved", handedOffAt: null });
      const resumed = s.call("browser_use", { ...script, operationId: pending.operationId }).then(
        (result) => result,
        () => null,
      );
      try {
        await wakeStarted.promise;
        expect(s.runBrowserScript).not.toHaveBeenCalled();
        expect(gate.phase).toBe("waking");
        expect(await read()).toMatchObject({ phase: "running" });
        expect(await operation()).toMatchObject({ state: "approved", handedOffAt: null });
        const home = commands(storeFixture, f.userId, {
          afterStop: (id, reason) =>
            s.agentWork.closeConnection(AgentConnectionIdSchema.parse(id), reason === "disconnect"),
        });
        switch (cut) {
          case "Stop":
            expect(
              await s.agentWork.stop({ ownerUserId: f.userId, connectionId: s.agent.id }),
            ).toEqual({ stopped: true });
            break;
          case "Disconnect":
            await home.revoke(s.agent.id);
            break;
          case "grant cut":
            await home.update(s.agent.id, { grant: granted });
            break;
          case "refused before any send":
            releaseWake.resolve();
            expect(await resumed).toMatchObject({
              structuredContent: { status: "refused", error: { code: "access_changed" } },
            });
            expect(await operation()).toMatchObject({
              state: "refused",
              outcome: "refused",
              handedOffAt: expect.any(Date),
              terminalEvidenceAt: expect.any(Date),
            });
            break;
          case "no cut":
            releaseWake.resolve();
            expect(await resumed).toMatchObject({ structuredContent: { status: "completed" } });
            expect(await operation()).toMatchObject({
              state: "completed",
              terminalEvidenceAt: expect.any(Date),
            });
            expect(s.runBrowserScript).toHaveBeenCalledOnce();
            break;
        }
        if (cut !== "no cut" && cut !== "refused before any send") {
          await reserveCancelled.promise;
          await s.agentWork.drain();
          expect(await operation()).toMatchObject({ state: "refused", handedOffAt: null });
          expect(s.runBrowserScript).not.toHaveBeenCalled();
        }
      } finally {
        releaseWake.resolve();
        await resumed;
        await waking.promise;
      }
    });
  }

  it("tells the agent's readers when a pooled call is refused before hand-off, so its view stops saying Running", async ({
    storeFixture,
  }) => {
    // Real Home: "This browser is not ready. Nothing was sent." was recorded, refused with no
    // hand-off, while the person's open view kept the call as "Running…".
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("pool-refused-published");
    const identity = {
      runnerId: f.runnerId,
      runtimeId: "pooled-browser",
      slotId: "slot",
      instanceId: randomUUID(),
      term: 1,
      epoch: 1,
    };
    await installBrowserPoolSlot(database, identity);
    const operation = () =>
      database
        .selectFrom("agentOperations")
        .select(["state", "handedOffAt"])
        .where("tool", "=", "browser_use")
        .executeTakeFirstOrThrow();
    let before: number | undefined;
    const s = await setUp(storeFixture, "pool-refused-published", {
      run: f,
      pooledBrowser: () => ({
        identity: () => identity,
        pageDocument: () => undefined,
        reserve: async () => {
          // What the person's view last read: the agent while this call waits for its browser.
          before = s.told.at(-1)?.activity ?? 0;
          throw new BrowserPoolAdmissionClosed("This browser is not ready. Nothing was sent.");
        },
      }),
    });
    const result = await s.call("browser_use", script);
    expect(result).toMatchObject({ structuredContent: { status: "refused" } });
    expect(await operation()).toMatchObject({ state: "refused", handedOffAt: null });
    expect(before).toBeDefined();
    expect(s.told.at(-1)).toMatchObject({ connectionId: s.agent.id, operations: [] });
    expect(s.told.at(-1)!.activity).toBeGreaterThan(before!);
  });

  it("refuses a pooled send with nothing sent only for an admission or authority reason, and fails it for any other", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("pool-unsent");
    const identity = {
      runnerId: f.runnerId,
      runtimeId: "pooled-browser",
      slotId: "slot",
      instanceId: randomUUID(),
      term: 1,
      epoch: 1,
    };
    await installBrowserPoolSlot(storeFixture.database, identity);
    const gate = new BrowserPoolGate();
    gate.set({ recovered: true, away: null, hold: null });
    const s = await setUp(storeFixture, "pool-unsent", {
      run: f,
      pooledBrowser: () => ({
        identity: () => identity,
        pageDocument: () => undefined,
        reserve: (signal) => gate.reserve(signal),
      }),
    });
    const cases = [
      {
        // A closed admission: the device was removed, or the browser could not be reached.
        error: new BrowserPoolAdmissionClosed("This device was removed. Nothing was sent."),
        status: "refused",
        code: "computer_offline",
        decision: { by: "refused", reason: "changed" },
      },
      {
        // The page the call named changed: it reads as not found.
        error: new OpensteerError({ code: "not_found", message: "This tab is unavailable." }),
        status: "refused",
        code: "not_found",
        decision: { by: "refused", reason: "changed" },
      },
      {
        // The authority recheck before a send.
        error: new OperationOutcomeUnknown(
          "The connected agent's access changed during this work.",
        ),
        status: "refused",
        code: "access_changed",
        decision: { by: "refused", reason: "authority" },
      },
      {
        // The work's own conflict is not a refusal: it failed, with its own code.
        error: new OpensteerError({
          code: "conflict",
          message: "This browser profile is already exclusively held.",
        }),
        status: "failed",
        code: "conflict",
        decision: { by: "full-access" },
      },
      {
        // Nor is an error of the script's machinery.
        error: new Error("The script runtime could not start."),
        status: "failed",
        code: "internal_error",
        decision: { by: "full-access" },
      },
    ] as const;
    const seen: string[] = [];
    for (const [index, entry] of cases.entries()) {
      s.runBrowserScript.mockRejectedValueOnce(entry.error);
      const result = await s.call("browser_use", { ...script, code: `print(${index})` });
      // A target that reads as not found carries no receipt: it must look like one never named.
      expect(result, JSON.stringify(result.content)).toMatchObject({
        isError: true,
        structuredContent:
          entry.code === "not_found"
            ? { error: { code: entry.code } }
            : { status: entry.status, error: { code: entry.code } },
      });
      if (entry.code === "not_found")
        expect(result.structuredContent).not.toHaveProperty("operationId");
      // A refusal says nothing was sent; nothing says part of it may have happened.
      expect(JSON.stringify(result.content)).not.toContain("may have happened");
      if (entry.status === "refused" && entry.code !== "not_found")
        expect(result.structuredContent).toMatchObject({
          error: { next: expect.stringContaining("Nothing was sent.") },
        });
      expect(JSON.stringify(result.content)).not.toContain("runner_offline");
      const operation = await storeFixture.database
        .selectFrom("agentOperations")
        .select(["id", "state", "outcome", "decision", "handedOffAt"])
        .where("tool", "=", "browser_use")
        .$if(seen.length > 0, (query) => query.where("id", "not in", seen as never[]))
        .executeTakeFirstOrThrow();
      seen.push(operation.id);
      expect(operation).toMatchObject({
        state: entry.status,
        outcome: entry.status,
        decision: entry.decision,
        handedOffAt: expect.any(Date),
      });
    }
    expect(gate.held).toBe(0);
  });

  for (const [sent, cause] of [
    [false, "narrowed"],
    [true, "narrowed"],
    [false, "stopped"],
  ] as const)
    it(`keeps pooled REPL output private after an authority cut (sent: ${sent}, ${cause})`, async ({
      storeFixture,
    }) => {
      const f = await storeFixture.startRunFixture(`pool-repl-cut-${sent}`);
      const identity = {
        runnerId: f.runnerId,
        runtimeId: "pooled-browser",
        slotId: "slot",
        instanceId: randomUUID(),
        term: 1,
        epoch: 1,
      };
      await installBrowserPoolSlot(storeFixture.database, identity);
      const gate = new BrowserPoolGate();
      gate.set({ recovered: true, away: null, hold: null });
      const s = await setUp(storeFixture, `pool-repl-cut-${sent}`, {
        run: f,
        pooledBrowser: () => ({
          identity: () => identity,
          pageDocument: () => undefined,
          reserve: (signal) => gate.reserve(signal),
        }),
      });
      let sends = 0;
      let requests = 0;
      const unexpected = async () => {
        throw new Error("Unexpected browser command");
      };
      const repl = new BrowserReplService({
        port: {
          listPages: async () => {
            sends++;
            return [];
          },
          openPage: unexpected,
          newPage: unexpected,
          command: unexpected,
          subscribe: () => () => {},
        },
      });
      try {
        s.runBrowserScript.mockImplementation(({ code, signal, recheck, browserSend }) =>
          repl.execute(
            "cut",
            code,
            signal,
            "cut",
            async () => {
              if (++requests === (sent ? 2 : 1)) {
                if (cause === "stopped") {
                  await s.agentWork.stop({ ownerUserId: s.f.userId, connectionId: s.agent.id });
                } else {
                  await storeFixture.database
                    .updateTable("agentConnections")
                    .set({ grantRevision: sql`grant_revision + 1` })
                    .where("id", "=", s.agent.id)
                    .execute();
                }
              }
              await recheck!();
              if (sent) {
                browserSend!.submitted();
                browserSend!.acknowledged();
              }
            },
            browserSend,
          ),
        );
        const result = await s.call("browser_use", {
          ...script,
          code: 'print("private-before-cut"); await pages(); try { await pages(); } catch {} print("private-after-cut");',
        });
        expect(result, JSON.stringify(result.content)).toMatchObject({
          isError: true,
          structuredContent: {
            status: sent ? "unknown" : "refused",
            error: {
              code: cause === "stopped" ? "stopped_by_person" : "access_changed",
              message:
                cause === "stopped"
                  ? "The person stopped this work."
                  : "The person changed this agent's access.",
              next: expect.stringContaining(
                sent
                  ? "Part of it may have happened."
                  : cause === "stopped"
                    ? "Nothing was sent. The person stopped you in Opensteer: stop, tell them, and ask them to press Resume there."
                    : "Nothing was sent.",
              ),
            },
          },
        });
        expect(JSON.stringify(result.content)).not.toContain("private-before-cut");
        expect(JSON.stringify(result.content)).not.toContain("private-after-cut");
        expect(sends).toBe(Number(sent));
        expect(
          await storeFixture.database
            .selectFrom("agentOperations")
            .select(["state", "outcome", "ending", "contactLostAt", "resultSummary"])
            .where("tool", "=", "browser_use")
            .executeTakeFirstOrThrow(),
        ).toMatchObject({
          state: sent ? "unknown" : "refused",
          outcome: sent ? "unknown" : "refused",
          ending: cause,
          resultSummary: null,
          ...(!sent ? { contactLostAt: null } : {}),
        });
      } finally {
        await repl.close();
      }
    });

  it.for([
    {
      method: null,
      sent: false,
      completed: false,
      status: "failed",
      detail: "It changed nothing. It is safe to try again.",
    },
    {
      method: "Accessibility.queryAXTree",
      sent: true,
      completed: false,
      status: "failed",
      detail: "1 action completed. The last was browser.open.",
    },
    {
      method: "Input.insertText",
      sent: false,
      completed: false,
      status: "failed",
      detail: "1 action completed. The last was browser.open.",
    },
    {
      method: "Accessibility.queryAXTree",
      sent: true,
      completed: true,
      status: "failed",
      detail: "2 actions completed. The last was Page.navigate. An action failed.",
    },
    {
      method: "Input.insertText",
      sent: true,
      completed: false,
      status: "unknown",
      detail:
        "A dispatched action may already have happened; observe before deciding what to do next.",
    },
  ] as const)(
    "records a script deadline with $method (sent: $sent, earlier input: $completed) as $status",
    async ({ method, sent, completed, status, detail }, { storeFixture }) => {
      const f = await storeFixture.startRunFixture("pool-script-deadline");
      const identity = {
        runnerId: f.runnerId,
        runtimeId: "pooled-browser",
        slotId: "slot",
        instanceId: randomUUID(),
        term: 1,
        epoch: 1,
      };
      await installBrowserPoolSlot(storeFixture.database, identity);
      const gate = new BrowserPoolGate();
      gate.set({ recovered: true, away: null, hold: null });
      const s = await setUp(storeFixture, "pool-script-deadline", {
        run: f,
        pooledBrowser: () => ({
          identity: () => identity,
          pageDocument: () => undefined,
          reserve: (signal) => gate.reserve(signal),
        }),
      });
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<string>();
      const schedule = vi.fn((_callback: () => void) => () => undefined);
      const target = { tabId: "tab", sessionId: "cdp-session", targetId: "target" };
      const repl = new BrowserReplService({
        clock: { now: Date.now, schedule },
        port: {
          listPages: async () => {
            entered.resolve();
            await reply.promise;
            return [];
          },
          openPage: async (_tabId, call) => {
            call.browserSend!.submitted();
            call.browserSend!.acknowledged();
            return target;
          },
          newPage: async () => target,
          command: async (_target, command, _params, _session, call) => {
            if (command === "Page.navigate" || command === "Input.dispatchKeyEvent") {
              call.browserSend!.submitted();
              call.browserSend!.acknowledged();
              if (command === "Input.dispatchKeyEvent") throw new Error("Rejected input");
              return "{}";
            }
            if (sent) call.browserSend!.submitted();
            entered.resolve();
            return reply.promise;
          },
          subscribe: () => () => {},
        },
      });
      try {
        s.runBrowserScript.mockImplementation(({ code, signal, recheck, browserSend }) =>
          repl.execute("deadline", code, signal, undefined, recheck, browserSend),
        );
        const args = {
          ...script,
          code: method
            ? `const page = await openPage("tab");
               ${completed ? 'await page.cdp("Page.navigate"); try { await page.cdp("Input.dispatchKeyEvent"); } catch {}' : ""}
               await page.cdp(${JSON.stringify(method)});`
            : "await pages();",
        };
        const running = s.call("browser_use", args);
        await entered.promise;
        schedule.mock.calls.at(-1)![0]();
        const response = await running;
        expect(response).toMatchObject({
          isError: true,
          structuredContent: {
            status,
            error: {
              code: status === "failed" ? "deadline" : "outcome-unknown",
              message: `Browser code reached its 100 second deadline. ${detail}`,
            },
            ...(status === "failed"
              ? {
                  next: method
                    ? "Check the current state before trying again."
                    : "It is safe to try again.",
                }
              : {}),
          },
        });
        expect(
          await storeFixture.database
            .selectFrom("agentOperations")
            .select(["state", "outcome"])
            .where("tool", "=", "browser_use")
            .executeTakeFirstOrThrow(),
        ).toMatchObject({ state: status, outcome: status });
        if (status === "failed") {
          const receipt = response.structuredContent as Record<string, unknown>;
          const replay = await s.call("browser_use", { ...args, operationId: receipt.operationId });
          expect(replay).toMatchObject({ isError: true, structuredContent: receipt });
          expect(s.runBrowserScript).toHaveBeenCalledTimes(1);
        }
      } finally {
        reply.resolve("{}");
        await repl.close();
      }
    },
  );

  for (const sent of [true, false])
    it(`gives a pooled script that ignores a restart its recorded outcome, ${sent ? "unknown after a send" : "refused with nothing sent"}`, async ({
      storeFixture,
    }) => {
      const f = await storeFixture.startRunFixture(`pool-forced-${sent}`);
      const identity = {
        runnerId: f.runnerId,
        runtimeId: "pooled-browser",
        slotId: "slot",
        instanceId: randomUUID(),
        term: 1,
        epoch: 1,
      };
      await installBrowserPoolSlot(storeFixture.database, identity);
      const gate = new BrowserPoolGate();
      gate.set({ recovered: true, away: null, hold: null });
      const s = await setUp(storeFixture, `pool-forced-${sent}`, {
        run: f,
        pooledBrowser: () => ({
          identity: () => identity,
          pageDocument: () => undefined,
          reserve: (signal) => gate.reserve(signal),
        }),
      });
      const running = Promise.withResolvers<void>();
      const hang = Promise.withResolvers<void>();
      s.runBrowserScript.mockImplementationOnce(async ({ browserSend }) => {
        if (sent) {
          await browserSend!.recheck();
          browserSend!.submitted();
        }
        running.resolve();
        // It ignores its abort.
        await hang.promise;
        return { content: [{ type: "text", text: "late" }] };
      });
      const call = s.call("browser_use", script);
      await running.promise;
      // The restart holds admission, and after its wait records what each holder did.
      gate.set({ hold: "restart" });
      await gate.settleHolders();
      const operation = () =>
        storeFixture.database
          .selectFrom("agentOperations")
          .select(["state", "outcome", "decision"])
          .where("tool", "=", "browser_use")
          .executeTakeFirstOrThrow();
      expect(await operation()).toMatchObject(
        sent
          ? { state: "unknown", outcome: "unknown" }
          : {
              state: "refused",
              outcome: "refused",
              decision: { by: "refused", reason: "changed" },
            },
      );
      // The script returns later: what was recorded stands.
      hang.resolve();
      expect((await call).structuredContent).toMatchObject({
        status: sent ? "unknown" : "refused",
      });
      expect(await operation()).toMatchObject({ state: sent ? "unknown" : "refused" });
      gate.set({ hold: null });
      expect(gate.held).toBe(0);
    });

  it("gives a holder whose hand-off commits while a restart settles it a durable outcome before the restart goes on", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("pool-handoff-window");
    const identity = {
      runnerId: f.runnerId,
      runtimeId: "pooled-browser",
      slotId: "slot",
      instanceId: randomUUID(),
      term: 1,
      epoch: 1,
    };
    await installBrowserPoolSlot(storeFixture.database, identity);
    const gate = new BrowserPoolGate();
    gate.set({ recovered: true, away: null, hold: null });
    const database = storeFixture.database;
    // The operation's row is locked by another session just before the hand-off's write, so that
    // write waits: the holder is between its reservation and the execution's own settler.
    const locked = Promise.withResolvers<number>();
    const unlock = Promise.withResolvers<void>();
    let holder: Promise<unknown> | undefined;
    let settled: Promise<void> | undefined;
    const s = await setUp(storeFixture, "pool-handoff-window", {
      run: f,
      pooledBrowser: () => ({
        identity: () => identity,
        pageDocument: () => undefined,
        reserve: async (signal) => {
          const { id } = await database
            .selectFrom("agentOperations")
            .select("id")
            .where("tool", "=", "browser_use")
            .executeTakeFirstOrThrow();
          holder = database.transaction().execute(async (tx) => {
            const { pid } = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx))
              .rows[0]!;
            await tx
              .selectFrom("agentOperations")
              .select("id")
              .where("id", "=", id)
              .forUpdate()
              .execute();
            locked.resolve(pid);
            await unlock.promise;
          });
          await locked.promise;
          return gate.reserve(signal);
        },
      }),
    });
    s.runBrowserScript.mockResolvedValueOnce({ content: [{ type: "text", text: "ran" }] });
    const call = s.call("browser_use", script);
    void call.catch(() => undefined);
    try {
      const blockerPid = await locked.promise;
      // The hand-off's write waits on the lock; the restart begins and settles every holder.
      await vi.waitFor(
        async () => expect(await blockedBehind(database, blockerPid)).toBeGreaterThan(0),
        { timeout: 10_000 },
      );
      gate.set({ hold: "restart" });
      settled = gate.settleHolders();
      void settled.catch(() => undefined);
      await vi.waitFor(
        async () => expect(await blockedBehind(database, blockerPid)).toBeGreaterThan(1),
        { timeout: 10_000 },
      );
      // The hand-off commits first, then the settlement's own write.
      unlock.resolve();
      await holder;
      await settled;
      // Before the restart may stop the guest, the handed-off operation has its outcome: refused,
      // since nothing can have been sent while the hold stood.
      expect(
        await database
          .selectFrom("agentOperations")
          .select(["state", "outcome"])
          .where("tool", "=", "browser_use")
          .executeTakeFirstOrThrow(),
      ).toMatchObject({ state: "refused", outcome: "refused" });
      await call;
      gate.set({ hold: null });
      expect(gate.held).toBe(0);
    } finally {
      unlock.resolve();
      gate.set({ hold: null });
      await Promise.allSettled([holder, settled, call]);
    }
  });

  it("lets a holder's settler take its own refusal of a handed-off operation as the outcome, with nothing more read", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("pool-settler-answer");
    const identity = {
      runnerId: f.runnerId,
      runtimeId: "pooled-browser",
      slotId: "slot",
      instanceId: randomUUID(),
      term: 1,
      epoch: 1,
    };
    await installBrowserPoolSlot(storeFixture.database, identity);
    const database = storeFixture.database;
    // The seam: the reservation the holder takes is this one, so its settler is held here, and
    // the work is held after its hand-off, before anything is sent.
    let settle: (() => Promise<void>) | undefined;
    const work = Promise.withResolvers<{ content: { type: "text"; text: string }[] }>();
    const s = await setUp(storeFixture, "pool-settler-answer", {
      run: f,
      pooledBrowser: () => ({
        identity: () => identity,
        pageDocument: () => undefined,
        reserve: async () => ({
          release: () => {},
          // The holder's own settler, the first registered (the execution's replaces it later).
          onForcedEnd: (settler: () => Promise<void>) => {
            settle ??= settler;
          },
        }),
      }),
    });
    s.runBrowserScript.mockImplementationOnce(() => work.promise);
    const call = s.call("browser_use", script);
    const state = async () =>
      (
        await database
          .selectFrom("agentOperations")
          .select("state")
          .where("tool", "=", "browser_use")
          .executeTakeFirstOrThrow()
      ).state;
    await vi.waitFor(async () => expect(await state()).toBe("handed-off"), { timeout: 10_000 });
    expect(settle).toBeDefined();
    // The settler reads the row once, writes its refusal, and takes that write's answer as the
    // outcome: no second read of the operation.
    // Counted on every Kysely the Home holds (the service's own store included), outside a
    // transaction: the reads, not the refusal's own write.
    let kysely = Object.getPrototypeOf(database) as {
      selectFrom: (...args: unknown[]) => unknown;
    };
    while (!Object.hasOwn(kysely, "selectFrom")) kysely = Object.getPrototypeOf(kysely);
    const select = kysely.selectFrom;
    const operationReads: unknown[] = [];
    kysely.selectFrom = function (this: { isTransaction: boolean }, ...args: unknown[]) {
      if (!this.isTransaction && args[0] === "agentOperations") operationReads.push(args[0]);
      return select.apply(this, args);
    };
    try {
      await settle!();
    } finally {
      kysely.selectFrom = select;
    }
    expect(operationReads).toHaveLength(1);
    expect(await state()).toBe("refused");
    work.resolve({ content: [{ type: "text", text: "ran" }] });
    await call.catch(() => undefined);
  });

  it("ends a restart's settlement of a holder whose row stays locked with the step's deadline", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("pool-settle-locked");
    const identity = {
      runnerId: f.runnerId,
      runtimeId: "pooled-browser",
      slotId: "slot",
      instanceId: randomUUID(),
      term: 1,
      epoch: 1,
    };
    await installBrowserPoolSlot(storeFixture.database, identity);
    const gate = new BrowserPoolGate();
    gate.set({ recovered: true, away: null, hold: null });
    const database = storeFixture.database;
    const locked = Promise.withResolvers<number>();
    const unlock = Promise.withResolvers<void>();
    let holder: Promise<unknown> | undefined;
    let settled: Promise<void> | undefined;
    const s = await setUp(storeFixture, "pool-settle-locked", {
      run: f,
      pooledBrowser: () => ({
        identity: () => identity,
        pageDocument: () => undefined,
        reserve: async (signal) => {
          const { id } = await database
            .selectFrom("agentOperations")
            .select("id")
            .where("tool", "=", "browser_use")
            .executeTakeFirstOrThrow();
          holder = database.transaction().execute(async (tx) => {
            const { pid } = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx))
              .rows[0]!;
            await tx
              .selectFrom("agentOperations")
              .select("id")
              .where("id", "=", id)
              .forUpdate()
              .execute();
            locked.resolve(pid);
            await unlock.promise;
          });
          await locked.promise;
          return gate.reserve(signal);
        },
      }),
    });
    s.runBrowserScript.mockResolvedValueOnce({ content: [{ type: "text", text: "ran" }] });
    const call = s.call("browser_use", script);
    void call.catch(() => undefined);
    try {
      const blockerPid = await locked.promise;
      await vi.waitFor(
        async () => expect(await blockedBehind(database, blockerPid)).toBeGreaterThan(0),
        { timeout: 10_000 },
      );
      gate.set({ hold: "restart" });
      // The row stays locked: the settlement waits on it only until its step's deadline.
      const started = Date.now();
      settled = withDatabaseOperationSignal(AbortSignal.timeout(1_000), Date.now() + 1_000, () =>
        gate.settleHolders(),
      );
      const outcome = await withTimeout(settled, 10_000, {
        timeoutError: () => new Error("The settlement still waits on the locked row."),
      }).then(
        () => "settled",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      expect(outcome).not.toBe("The settlement still waits on the locked row.");
      expect(outcome).not.toBe("settled");
      expect(Date.now() - started).toBeLessThan(5_000);
      // And nothing of it is left behind: no statement of the settlement still waits on the row
      // after its step ended (only the hand-off's own write does).
      await vi.waitFor(async () =>
        expect(
          (
            await sql<{ query: string }>`
              select query from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'
                and query like 'update "agent_operations" set "state" = $1, "outcome"%'
            `.execute(database)
          ).rows,
        ).toEqual([]),
      );
      unlock.resolve();
      await holder;
      gate.set({ hold: null });
    } finally {
      unlock.resolve();
      gate.set({ hold: null });
      await Promise.allSettled([holder, settled, call]);
    }
  });

  it("settles a holder whose operation was reviewed again while it waited, with its current revision", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("pool-settle-revised");
    const identity = {
      runnerId: f.runnerId,
      runtimeId: "pooled-browser",
      slotId: "slot",
      instanceId: randomUUID(),
      term: 1,
      epoch: 1,
    };
    await installBrowserPoolSlot(storeFixture.database, identity);
    const gate = new BrowserPoolGate();
    gate.set({ recovered: true, away: null, hold: null });
    const database = storeFixture.database;
    const locked = Promise.withResolvers<number>();
    const unlock = Promise.withResolvers<void>();
    let holder: Promise<unknown> | undefined;
    let settled: Promise<void> | undefined;
    const s = await setUp(storeFixture, "pool-settle-revised", {
      run: f,
      pooledBrowser: () => ({
        identity: () => identity,
        pageDocument: () => undefined,
        reserve: async (signal) => {
          const { id } = await database
            .selectFrom("agentOperations")
            .select("id")
            .where("tool", "=", "browser_use")
            .executeTakeFirstOrThrow();
          // The operation is reviewed again under a newer grant while its holder waits: the
          // review commits after the hand-off and the restart's settlement both read it.
          holder = database.transaction().execute(async (tx) => {
            const { pid } = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx))
              .rows[0]!;
            await tx
              .selectFrom("agentOperations")
              .select("id")
              .where("id", "=", id)
              .forUpdate()
              .execute();
            await tx
              .updateTable("agentOperations")
              .set({ grantRevision: sql`grant_revision + 1` })
              .where("id", "=", id)
              .execute();
            locked.resolve(pid);
            await unlock.promise;
          });
          await locked.promise;
          return gate.reserve(signal);
        },
      }),
    });
    s.runBrowserScript.mockResolvedValueOnce({ content: [{ type: "text", text: "ran" }] });
    const call = s.call("browser_use", script);
    void call.catch(() => undefined);
    try {
      const blockerPid = await locked.promise;
      await vi.waitFor(
        async () => expect(await blockedBehind(database, blockerPid)).toBeGreaterThan(0),
        { timeout: 10_000 },
      );
      gate.set({ hold: "restart" });
      settled = gate.settleHolders();
      void settled.catch(() => undefined);
      await vi.waitFor(
        async () => expect(await blockedBehind(database, blockerPid)).toBeGreaterThan(1),
        { timeout: 10_000 },
      );
      unlock.resolve();
      await holder;
      await settled;
      expect(
        await database
          .selectFrom("agentOperations")
          .select(["state", "outcome"])
          .where("tool", "=", "browser_use")
          .executeTakeFirstOrThrow(),
      ).toMatchObject({ state: "refused", outcome: "refused" });
      await call;
      gate.set({ hold: null });
    } finally {
      unlock.resolve();
      gate.set({ hold: null });
      await Promise.allSettled([holder, settled, call]);
    }
  });

  it("refuses a pooled operation whose reservation failed under the revision it holds now, after it was reviewed again", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("pool-reserve-revised");
    const identity = {
      runnerId: f.runnerId,
      runtimeId: "pooled-browser",
      slotId: "slot",
      instanceId: randomUUID(),
      term: 1,
      epoch: 1,
    };
    await installBrowserPoolSlot(storeFixture.database, identity);
    const database = storeFixture.database;
    const s = await setUp(storeFixture, "pool-reserve-revised", {
      run: f,
      pooledBrowser: () => ({
        identity: () => identity,
        pageDocument: () => undefined,
        // The operation is reviewed again while its reservation waits; then the reservation
        // fails, with nothing handed off.
        reserve: async () => {
          await database
            .updateTable("agentOperations")
            .set({ grantRevision: sql`grant_revision + 1` })
            .where("tool", "=", "browser_use")
            .execute();
          throw new Error("The browser could not be reserved.");
        },
      }),
    });
    await s.call("browser_use", script).catch(() => undefined);
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["state", "outcome"])
        .where("tool", "=", "browser_use")
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ state: "refused", outcome: "refused" });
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

  it("returns guidance instead of reissuing a completed browser connection", async ({
    storeFixture,
  }) => {
    const tabId = createId("tab");
    const sessionId = BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`);
    const issueTicket = vi.fn<BrowserToolPorts["issueTicket"]>(async () => {
      const ticket = randomUUID();
      return { ticket, path: `/cdp/${ticket}`, mode: "whole-context" };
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
  });

  it("shows its owner the agent at work while an approved call runs, and the person's Stop cuts it", async ({
    storeFixture,
  }) => {
    const s = await setUp(storeFixture, "work-owner-stop", { accessMode: "approval-required" });
    const { database, store } = storeFixture;
    const pending = await s.ok("browser_use", script);
    expect(pending.status).toBe("pending");
    const requestId = pending.requestId as RequestId;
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
    const running = s.call("browser_use", { ...script, operationId: pending.operationId });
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
        operations: [{ id: pending.operationId, tool: "browser_use" }],
      });
      expect(
        connectedAgentsNow({ agentLive: { [s.agent.id]: live! }, waitingRequests: [] }),
      ).toMatchObject([{ connectionId: s.agent.id, state: "working" }]);

      expect(await s.agentWork.stop({ ownerUserId: s.f.userId, connectionId: s.agent.id })).toEqual(
        { stopped: true },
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
      (await needsYouPage(store.database, { userId: s.f.userId })).entries.flatMap((entry) =>
        entry.kind === "request" ? [entry.request.id] : [],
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
    expect(request.presentation).toMatchObject({
      title: "Run a script in Work?",
      detailFormat: "plain",
      detail: `Work · Mac\n“\u2068Test agent\u2069” wants to run a script in Work.\n\nWhat it will run:\n${code}`,
      fields: [{ choices: [{ label: "Allow once" }, { label: "Don't allow" }] }],
    });
    expect(request.agentOperation).toMatchObject({
      summary: "Work · Mac\n“\u2068Test agent\u2069” wants to run a script in Work.",
    });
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
      tool: "unmapped_internal_tool",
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
      detail:
        "“\u2068Test agent\u2069” wants to act on Work.\n\nWhat it will run:\nApply the change",
      detailFormat: "plain",
    });
    expect(request.agentOperation).toMatchObject({
      summary: "“\u2068Test agent\u2069” wants to act on Work.",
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
      tool: string;
      target: AgentOperationTarget;
      question: string;
      line: string;
    }[] = [
      {
        tool: "computer_use",
        target: {
          device,
          name: "com.example.editor",
          grant: {
            kind: "computer-app",
            approvalId: "editor-approval",
            deviceId: device.id,
            app: { kind: "mac-app", bundleId: "com.example.editor", teamId: null },
          },
        },
        question: "Let “\u2068Test agent\u2069” use com.example.editor on Studio Mac?",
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
        tool: "tab_open",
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
        tool: "tab_open",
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
    const release = s.agentWork.connectionOpened(binding, null)!;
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
      expect(operationRow(listed!).detail).toBe(
        "You stopped this while it ran. Part of it may have happened. Check before trying again.",
      );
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
          ).toEqual({ stopped: true });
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
      expect(operationRow(listed!).detail).toBe(
        "You disconnected this agent while this ran. Part of it may have happened. Check before trying again.",
      );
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

  for (const [state, cut] of [
    ["completed", "Disconnect"],
    ["completed", "a narrowed grant"],
    ["failed", "Disconnect"],
    ["unknown", "Disconnect"],
  ] as const)
    it(`answers a ${state} script that returns after ${cut} with its receipt alone`, async ({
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
        if (cut === "Disconnect") await change.revoke(s.agent.id);
        else
          await change.update(s.agent.id, {
            grant: { scope: "selected", tasks: false, resources: [] },
          });
        held.release();
        const result = await running;
        const row = await storeFixture.database
          .selectFrom("agentOperations")
          .select(["id", "state"])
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
      } finally {
        held.release();
        await running.catch(() => undefined);
      }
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
    expect(byId.length).toBe(5);
    expect(byKey.length).toBe(5);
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
      tool: "tab_open",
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

  it("records a browser that was not ready as nothing sent, for the agent and the person, never as access that changed", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("pool-not-ready");
    const identity = {
      runnerId: f.runnerId,
      runtimeId: "pooled-browser",
      slotId: "slot",
      instanceId: randomUUID(),
      term: 1,
      epoch: 1,
    };
    await installBrowserPoolSlot(storeFixture.database, identity);
    const s = await setUp(storeFixture, "pool-not-ready", {
      run: f,
      pooledBrowser: () => ({
        identity: () => identity,
        pageDocument: () => undefined,
        // The gate's own refusal of a browser it could not get ready.
        reserve: async () => {
          throw new BrowserPoolAdmissionClosed("This browser is not ready. Nothing was sent.");
        },
      }),
    });
    const result = await s.call("browser_use", script);
    expect(result, JSON.stringify(result.content)).toMatchObject({
      isError: true,
      structuredContent: {
        status: "refused",
        error: {
          code: "computer_offline",
          message: "This browser is not ready. Nothing was sent.",
        },
      },
    });
    const operationId = (result.structuredContent as { operationId: never }).operationId;
    expect(
      await storeFixture.database
        .selectFrom("agentOperations")
        .select(["state", "decision", "handedOffAt"])
        .where("id", "=", operationId)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      state: "refused",
      decision: {
        by: "refused",
        reason: "changed",
        message: "This browser is not ready. Nothing was sent.",
      },
      handedOffAt: null,
    });
    const [listed] = (
      await listAgentOperations(storeFixture.database, {
        userId: s.f.userId,
        connectionId: s.agent.id,
        limit: 1,
      })
    ).operations;
    expect(operationRow(listed!)).toMatchObject({
      allowedBy: null,
      outcome: { label: "Not sent" },
      detail: "This browser is not ready. Nothing was sent.",
    });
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
        tool: "tab_open",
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
      failed: { finish: (work) => work.end.reject(new Error("The app was not there.")) },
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
        tool: "tab_open",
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
            "The browser did not confirm the outcome. The action may have happened. Observe the page before trying again.";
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
        tool: "tab_open",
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
      tool: "tab_open",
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
    expect(await stop()).toEqual({ stopped: true });
    // A second Stop changes nothing.
    expect(await stop()).toEqual({ stopped: false });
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
          tool: "tab_open",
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
    expect(s.agentWork.connectionOpened(first, null)).toBeUndefined();
    await s.agentWork.resume({ ownerUserId: s.f.userId, connectionId: s.agent.id });
    await s.direct("second");
    // The frames of the generation before still arrive: none counts in this one.
    s.agentWork.liveWork.note(first, tab);
    expect(s.agentWork.connectionOpened(first, null)).toBeUndefined();
    expect(s.agentWork.liveWork.current(s.f.userId)).toMatchObject([
      { connectionId: s.agent.id, connections: 0, place: null },
    ]);
    // Its own generation's frames do.
    s.agentWork.liveWork.note(second, tab);
    const release = s.agentWork.connectionOpened(second, null);
    expect(release).toBeDefined();
    expect(s.agentWork.liveWork.current(s.f.userId)).toMatchObject([
      { connectionId: s.agent.id, connections: 1, place: { kind: "tab", tabId: tab } },
    ]);
    release!();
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
});
