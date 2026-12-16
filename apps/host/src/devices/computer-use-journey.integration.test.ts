import {
  DeviceIdSchema,
  createId,
  placeInputFailure,
  type ContentPart,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { personalTestExecution } from "../mcp/personal-execution.test-support.js";
import { readToolRecords, ProductToolsTestClient } from "../mcp/product-tools.test-support.js";
import {
  createDatabase,
  IntegrationPlatformStore,
  OpensteerStore,
  readTranscriptPage,
  readPersonalDetailSnapshot,
} from "@opensteer/database";
import type { TranscriptOrderCursor } from "@opensteer/protocol/transcript";
import { resolvedInputParts } from "@opensteer/harness";
import {
  CommandService,
  KeyedAdmissionQueue,
  RealtimeHub,
  type RealtimeSink,
  type PersonalSyncSocket,
} from "@opensteer/orchestration";
import {
  BrowserSurfaceIdSchema,
  ComputerUseSessionIdSchema,
  createBrowserSessionId,
  type BrowserTabOpenBinding,
  type PendingAgentEvent,
} from "@opensteer/protocol";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import { sql } from "kysely";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { continuationMessage } from "../agents/continuation-service.js";
import { ComputerUseService } from "../computer-use/computer-use-service.js";
import { PlaceContextService } from "../computer-use/place-context-service.js";
import { signHostDiscovery } from "../identity/host-keys.js";
import {
  createMachineAccessDatabase,
  startPrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { createHostRuntime } from "../runtime/runtime.js";
import { createHostServer } from "../server.js";
import { hostServerTestDependencies } from "../server/host-server-test-harness.js";
import { injectRpcRequest } from "../server/test-host-api-request.js";
import {
  apps,
  createWorld,
  FakeMac,
  inventorySource,
  json,
  mac,
  macRow,
  observeMacWindow,
  phone,
  refusal,
  startRun,
  text,
  toolRefusal,
  tree,
  windowIds,
} from "./computer-use-journey.test-support.js";
import { mcp, type ToolResult } from "./computer-use-mcp.test-support.js";

vi.mock(
  "@modelcontextprotocol/sdk/server/mcp.js",
  () => import("./computer-use-mcp.test-support.js"),
);
vi.mock(
  "@modelcontextprotocol/sdk/server/streamableHttp.js",
  () => import("./computer-use-mcp.test-support.js"),
);

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// The integration launcher supplies a private PostgreSQL database.
const integration = baseDatabaseUrl ? describe : describe.skip;

/**
 * The whole computer-use journey as a model walks it: the real gateway MCP
 * handlers, the real platform and session services, real Postgres stores, and
 * fake Macs and phones answering on real fenced `integrations` streams.
 * Assertions cover the model's answers, the dispatched frames and durable
 * execution authority. The phone's journey and a connected agent's are in
 * computer-use-phone-journey and computer-use-connected-agent-journey.
 */

integration.sequential("Computer use, end to end as a model sees it", () => {
  let isolated: Awaited<ReturnType<typeof createMachineAccessDatabase>>;
  let database: ReturnType<typeof createDatabase>;
  beforeAll(async () => {
    isolated = await createMachineAccessDatabase(baseDatabaseUrl!);
    database = createDatabase({
      applicationName: "host-computer-use-journey-test",
      connectionString: isolated.url,
      maxConnections: 4,
    });
  }, 120_000);
  beforeEach(async () => {
    mcp.callHandler = undefined;
    mcp.listHandler = undefined;
    mcp.registrations = 0;
    await sql`truncate table credential_vault_canaries, deployments,users,runners restart identity cascade`.execute(
      database,
    );
  });
  afterAll(async () => {
    await database?.destroy();
    await isolated?.drop();
  });

  it("runs computer code through the authenticated Run gateway and tears it down", async () => {
    const world = await createWorld(database);
    try {
      const run = await world.startRun("Use computer code");
      const gateway = await world.gateway(run);
      const first = await gateway.call("computer_use", {
        code: "globalThis.value = 40; return value + 2",
      });
      expect(first.isError, JSON.stringify(first)).toBeUndefined();
      expect(text(first)).toContain("42");
      expect(text(await gateway.call("computer_use", { code: "return ++value" }))).toContain("41");
      expect(
        (await gateway.call("computer_use", { code: 'throw new Error("script failed")' })).isError,
      ).toBe(true);
      expect(text(await gateway.call("computer_use", { code: "return value" }))).toBe("41");
      const warm = await world.gateway(await world.startRun("Warm engine, new Run"));
      expect(text(await warm.call("computer_use", { code: "return typeof value" }))).toBe(
        '"undefined"',
      );
      const trigger = await world.gateway(run, true);
      expect((await trigger.call("computer_use", { code: "return 1" })).isError).toBeUndefined();
      const artifactDirectory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
      if (artifactDirectory) {
        await mkdir(artifactDirectory, { recursive: true });
        await writeFile(
          path.join(artifactDirectory, "computer-repl-journey.json"),
          JSON.stringify({ first }, null, 2),
        );
      }
    } finally {
      await world.close();
    }
  });

  const computerCalls = (database: OpensteerStore["database"], runId: RunId) =>
    database
      .selectFrom("toolCalls")
      .selectAll()
      .where("runId", "=", runId)
      .where("origin", "=", "host-computer")
      .orderBy("startedAt")
      .orderBy("completionOrder")
      .execute();

  it("persists Host computer operation pairs without Runner ordinals and finalizes after restart", async () => {
    const world = await createWorld(database);
    try {
      const run = await world.startRun("Record computer operations");
      const subject = {
        account: "Notes",
        computerApp: {
          app: "Notes",
          bundleId: apps.notes.bundleId,
          computer: mac,
          runnerId: DeviceIdSchema.parse(world.macId),
        },
        effect: "read" as const,
        integration: "Computer use",
        operation: { name: "observe", title: "Observe Notes" },
      };
      const started = await world.persistence.computerOperations.start({
        context: run.claims,
        operation: "observe",
        subject,
      });
      await new IntegrationPlatformStore(database).computerOperations.finalize();
      await world.persistence.computerOperations.finalize();
      const rows = await database
        .selectFrom("toolCalls")
        .select([
          "id",
          "origin",
          "status",
          "startedAt",
          "completedAt",
          "bindingGeneration",
          "isError",
          "output",
        ])
        .where("runId", "=", run.runId)
        .where("origin", "=", "host-computer")
        .execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: started.toolCallId,
        origin: "host-computer",
        status: "interrupted",
        isError: null,
        output: null,
        startedAt: expect.any(Date),
        completedAt: expect.any(Date),
      });
      expect(
        await database
          .selectFrom("runnerEventReceipts")
          .select("ordinal")
          .where("runId", "=", run.runId)
          .where("ordinal", ">", 0)
          .limit(1)
          .execute(),
      ).toEqual([]);
    } finally {
      await world.close();
    }
  });

  it("reloads reordered Host transcript pairs across turn pages and cancels unfinished steps on Host restart", async () => {
    const host = await startPrivateMachineHost(isolated.url);
    // The scripted engine owns both turns; a live continuation worker would race it.
    await host.runtime.close();
    const world = await createWorld(database, { phone: true, ownerUserId: host.ownerId });
    let restarted: Awaited<ReturnType<typeof createHostRuntime>> | undefined;
    try {
      const first = await world.startRun("Paginated phone transcript");
      const gateway = await world.gateway(first);
      await replPhone(world, gateway);
      expect(
        (
          await gateway.call("computer_use", {
            code: 'const p=await phone("Pixel 8"); await p.observe(); await p.tap(1); await p.release()',
          })
        ).isError,
      ).toBeUndefined();
      const store = new OpensteerStore(database);
      const hostCalls = await computerCalls(database, first.runId);
      expect(hostCalls.map((call) => call.tool?.name)).toEqual([
        "computer.bind",
        "computer.observe",
        "computer.act",
        "computer.release",
      ]);
      const outer: PendingAgentEvent = {
        bindingGeneration: first.claims.bindingGeneration,
        environmentId: first.environmentId,
        threadId: first.threadId,
        runId: first.runId,

        emittedAt: new Date().toISOString(),
        ordinal: 1,
        type: "tool.started",
        data: {
          callId: "outer-computer",
          tool: { name: "computer_use", namespace: "opensteer.integrations" },
          arguments: { code: "await p.tap(1)" },
        },
      };
      const commit = (event: PendingAgentEvent) =>
        store.commitRunnerEvent({
          environmentId: first.environmentId,
          runnerBootId: first.runnerBootId,
          runnerId: first.agentRunnerId,
          event,
        });
      const { providerSessionId } = await database
        .selectFrom("runs")
        .select("providerSessionId")
        .where("id", "=", first.runId)
        .executeTakeFirstOrThrow();
      if (!providerSessionId) throw new Error("Missing native session");
      await store.bindProviderSession({
        bindingGeneration: first.claims.bindingGeneration,
        harnessInstanceId: world.owner.harnessInstanceId,
        providerSessionId,
        providerSessionReference: `native:${first.threadId}`,
        runId: first.runId,
        runnerBootId: first.runnerBootId,
        runnerId: first.agentRunnerId,
        threadId: first.threadId,
      });
      await commit(outer);
      const byPosition = await database
        .selectFrom("transcriptItems")
        .select("toolCallId")
        .where("runId", "=", first.runId)
        .where("kind", "=", "tool")
        .orderBy("position")
        .execute();
      expect(byPosition.map(({ toolCallId }) => toolCallId)).toEqual([
        ...hostCalls.map(({ id }) => id),
        expect.any(String),
      ]);
      await commit({
        ...outer,
        ordinal: 2,
        type: "tool.completed",
        data: { callId: "outer-computer", isError: false, output: { text: "Finished" } },
      });
      await commit({ ...outer, ordinal: 3, type: "run.completed", data: { status: "completed" } });
      await world.platform.devices.endComputerRun(first.runId);
      const second = await startRun(world.store, world.owner, "Next turn", first.threadId);
      const next = await world.gateway(second);
      expect(
        (
          await next.call("computer_use", {
            code: 'const p=await phone("Pixel 8"); await p.observe()',
          })
        ).isError,
      ).toBeUndefined();
      const subject = hostCalls[0]?.integration;
      if (!subject) throw new Error("Missing admitted phone subject");
      const unfinished = await world.persistence.computerOperations.start({
        context: second.claims,
        operation: "act",
        subject: { ...subject, effect: "write", operation: { name: "act", title: "Act" } },
      });
      const scope = { kind: "thread" as const, threadId: first.threadId };
      const expected = await database
        .selectFrom("transcriptItems")
        .select("id")
        .where("threadId", "=", first.threadId)
        .where("nodeId", "is", null)
        .where("visible", "=", true)
        .orderBy("position")
        .orderBy("id")
        .execute();
      const paged: { id: string; runId: RunId | null; kind: string }[] = [];
      let cursor: TranscriptOrderCursor | null = null;
      let pages = 0;
      do {
        const page: Awaited<ReturnType<typeof readTranscriptPage>> = await readTranscriptPage(
          database,
          {
            viewerId: host.ownerId,
            scope,
            limit: 2,
            ...(cursor ? { cursor } : {}),
          },
        );
        if (page.kind !== "page") throw new Error("Missing transcript page");
        paged.unshift(...page.items);
        pages++;
        cursor = page.nextBefore;
      } while (cursor);
      expect(pages).toBeGreaterThan(2);
      expect(paged.map(({ id }) => id)).toEqual(expected.map(({ id }) => id));
      expect(new Set(paged.map(({ runId }) => runId))).toEqual(
        new Set([first.runId, second.runId]),
      );
      for (const call of hostCalls) {
        expect(call.status).toBe("completed");
        expect(paged.filter(({ id }) => id === `tool:${call.id}`)).toHaveLength(1);
        expect(call.arguments).toEqual({});
        expect(call.integration?.phone?.computer).toBe(phone);
      }
      await host.runtime.close();
      restarted = await createHostRuntime(host.config, { logger: { level: "error" } });
      if (restarted.kind !== "personal") throw new Error("Expected Personal Host");
      await restarted.listen();
      const cancelled = await database
        .selectFrom("toolCalls")
        .select(["status", "output", "isError"])
        .where("runId", "=", second.runId)
        .where("id", "=", unfinished.toolCallId)
        .executeTakeFirstOrThrow();
      expect(cancelled).toMatchObject({
        status: "interrupted",
        isError: null,
        output: null,
      });
      expect(
        await database
          .selectFrom("transcriptItems")
          .select("view")
          .where("id", "=", `tool:${unfinished.toolCallId}`)
          .executeTakeFirstOrThrow(),
      ).toMatchObject({ view: { status: "stopped" } });
      await new IntegrationPlatformStore(database).computerOperations.finalize();
      expect(
        await database
          .selectFrom("toolCalls")
          .select(["status", "output", "isError"])
          .where("id", "=", unfinished.toolCallId)
          .executeTakeFirstOrThrow(),
      ).toEqual(cancelled);
      const dir = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
      if (dir) {
        await mkdir(dir, { recursive: true });
        await writeFile(
          path.join(dir, "computer-transcript-reload.json"),
          JSON.stringify({ pages, paged, cancelled }, null, 2),
        );
      }
    } finally {
      await world.close();
      await restarted?.close();
      await host.close();
    }
  }, 90_000);

  async function replPhone(
    world: Awaited<ReturnType<typeof createWorld>>,
    gateway: Awaited<ReturnType<typeof world.gateway>>,
    access: "read" | "read-write" = "read-write",
  ) {
    if (!world.phoneId || !world.fakePhone) throw new Error("Missing phone");
    const result = await gateway.call("access_request", {
      ask: { kind: "phone", computerId: world.phoneId, access },
      reason: "Use the phone",
    });
    expect(result.isError).toBeUndefined();
    const setup = (await world.persistence.listComputerAppSetupRequests(world.owner.userId)).find(
      (row) => row.definitionId === "android-phone",
    );
    if (!setup) throw new Error("Missing phone approval");
    await world.allowPhoneFromClient(setup);
    return world.fakePhone;
  }

  it("keeps the Run inventory fixed and checks computer execution availability per call", async () => {
    const world = await createWorld(database);
    try {
      const run = await world.startRun("Capability gating");
      const gateway = await world.gateway(run);
      expect(await gateway.list()).toMatchObject({
        tools: expect.arrayContaining([expect.objectContaining({ name: "computer_use" })]),
      });
      world.executionCapability.on = false;
      const listed = (await gateway.list()) as { tools: { name: string }[] };
      expect(listed.tools.map((row) => row.name)).toContain("computer_use");
      expect((await gateway.call("computer_use", { code: "return 1" })).isError).toBe(true);
      world.executionCapability.on = true;
      const trigger = await world.gateway(run, true);
      expect(
        ((await trigger.list()) as { tools: { name: string }[] }).tools.map((row) => row.name),
      ).toContain("computer_use");
      expect((await trigger.call("computer_use", { code: "return 1" })).isError).toBeUndefined();
    } finally {
      await world.close();
    }
  });

  it("computer REPL phones serialize aliases, reindex explicitly, emit images in order and persist receipts", async () => {
    const world = await createWorld(database, { phone: true });
    try {
      const run = await world.startRun("Use phone through code");
      const gateway = await world.gateway(run);
      const fake = await replPhone(world, gateway);
      world.imageGate.on = true;
      const result = await gateway.call("computer_use", {
        code: 'const p=await phone("Pixel 8"); const alias=await phone("Pixel 8"); await p.observe(); await Promise.all([p.tap(1),alias.type("hello")]); await p.release(); return "finished"',
      });
      expect(result.isError, JSON.stringify(result)).toBeUndefined();
      expect(result.content.map((block) => block.type)).toEqual([
        "text",
        "image",
        "text",
        "text",
        "image",
        "text",
        "text",
        "image",
        "text",
      ]);
      expect(
        fake.frames
          .filter((frame) => frame.operation === "act")
          .map((frame) => frame.params.observationId),
      ).toEqual(["phone-obs-3", "phone-obs-4"]);
      expect(fake.completedActions).toBe(2);
      const rows = await database
        .selectFrom("toolCalls")
        .selectAll()
        .where("runId", "=", run.runId)
        .where("origin", "=", "host-computer")
        .orderBy("completionOrder")
        .execute();
      expect(rows).toHaveLength(6);
      expect(rows.every((row) => row.status === "completed" && row.isError === false)).toBe(true);
      expect(JSON.stringify(rows)).not.toContain('"hello"');
      const discovery = json(await gateway.call("computer_apps", { query: "Android phone" }));
      expect(JSON.stringify(discovery)).not.toContain("toolRef");
      const listed = await gateway.call("computer_use", {
        code: 'const [entry]=await phones(); const p=await phone("Pixel 8"); return [entry.definitionId, entry.platform, entry.navigation, entry.access, await p.installedApps({query:"mess"})]',
      });
      expect(listed.isError, JSON.stringify(listed)).toBeUndefined();
      expect(JSON.parse(text(listed).split("\n").at(-1)!)).toEqual([
        "android-phone",
        "android",
        ["back", "home", "recents", "notifications", "quickSettings"],
        "read-write",
        { apps: [{ label: "Messages", appId: "com.google.android.apps.messaging" }], total: 1 },
      ]);
      const initialTabs = await world.tabStore.snapshot(world.owner.userId);
      expect(initialTabs.rows).toHaveLength(1);
      const nativeTab = initialTabs.rows[0]!;
      expect(nativeTab).toMatchObject({ kind: "phone", computerId: world.phoneId, generation: 1 });
      const rebound = await gateway.call("computer_use", {
        code: `globalThis.activePhone=await tab(${JSON.stringify(nativeTab.id)});await activePhone.observe();return activePhone.tabId`,
      });
      expect(rebound.isError, JSON.stringify(rebound)).toBeUndefined();
      expect(text(rebound)).toContain(JSON.stringify(nativeTab.id));
      expect((await world.tabStore.snapshot(world.owner.userId)).rows).toEqual(initialTabs.rows);
      const closes = fake.received("close");
      await world.tabs.close(
        { kind: "person", ownerId: world.owner.userId },
        [nativeTab.id],
        "close-phone-tab",
      );
      expect((await world.tabStore.snapshot(world.owner.userId)).rows).toEqual([]);
      expect(fake.received("close")).toBe(closes);
      const ongoing = await gateway.call("computer_use", { code: "await activePhone.tap(1)" });
      expect(ongoing.isError, JSON.stringify(ongoing)).toBeUndefined();
      expect(fake.completedActions).toBe(3);
      const closed = await gateway.call("computer_use", {
        code: `await tab(${JSON.stringify(nativeTab.id)})`,
      });
      expect(closed.isError).toBe(true);
      expect((await world.tabStore.snapshot(world.owner.userId)).rows).toEqual([]);
      const artifactDirectory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
      if (artifactDirectory) {
        await mkdir(artifactDirectory, { recursive: true });
        await writeFile(
          path.join(artifactDirectory, "computer-repl-phone.json"),
          JSON.stringify({ result, rows, frames: fake.frames }, null, 2),
        );
      }
    } finally {
      await world.close();
    }
  });

  it.each(["approval-required", "auto-accept-edits"] as const)(
    "reviews a phone script once in %s and never sends a declined action",
    async (accessMode) => {
      const world = await createWorld(database, { phone: true });
      try {
        const run = await world.startRun("Change one phone");
        const fake = await replPhone(world, await world.gateway(run));
        await database
          .updateTable("threads")
          .set({ accessMode })
          .where("id", "=", run.threadId)
          .execute();
        await database
          .updateTable("runs")
          .set({ accessMode })
          .where("id", "=", run.runId)
          .execute();
        const gateway = await world.gateway(run);
        const invoke = (code: string, operationKey: string) =>
          gateway.call("computer_use", { code, operationKey });
        const read = 'const p=await phone("Pixel 8"); await p.observe();';
        const change = read + " await p.tap(1); await p.tap(2);";
        const observed = await invoke(read, "read");
        expect(observed, JSON.stringify(observed)).not.toHaveProperty("isError");
        expect(JSON.stringify(observed)).not.toContain("pending");
        const requests = () =>
          database
            .selectFrom("requests")
            .selectAll()
            .where("originatingRunId", "=", run.runId)
            .where("kind", "=", "person.question")
            .where("status", "=", "pending")
            .execute();
        expect(await requests()).toHaveLength(0);
        for (const allow of [false, true]) {
          const result = await invoke(change, String(allow));
          expect(result, JSON.stringify(result)).toMatchObject({
            status: "pending",
          });
          expect(fake.received("act")).toBe(0);
          const pending = await requests();
          expect(pending).toHaveLength(1);
          const requestId = pending[0]!.id;
          await world.store.requests.answerPersonQuestion({
            requestId,
            expectedRevision: (await world.store.requests.revision(requestId))!,
            resolvedBy: world.owner.userId,
            response: { kind: "form", answers: { decision: [allow ? "allow" : "deny"] } },
          });
          if (!allow) {
            expect(JSON.stringify(await invoke(change, requestId))).toMatch(/declined/u);
            expect(fake.received("act")).toBe(0);
          } else {
            expect(JSON.stringify(await invoke(change + " ", requestId))).toMatch(/changed/u);
            const done = await invoke(change, requestId);
            expect(done, JSON.stringify(done)).not.toHaveProperty("isError");
            expect(fake.received("act")).toBe(2);
            expect(JSON.stringify(await invoke(change, requestId))).toMatch(/changed/u);
            expect(fake.received("act")).toBe(2);
          }
        }
        if (accessMode === "auto-accept-edits") {
          expect(await invoke(change, "before-mode-change")).toMatchObject({
            status: "pending",
          });
          const requestId = (await requests())[0]!.id;
          await world.store.requests.answerPersonQuestion({
            requestId,
            expectedRevision: (await world.store.requests.revision(requestId))!,
            resolvedBy: world.owner.userId,
            response: { kind: "form", answers: { decision: ["allow"] } },
          });
          await database
            .updateTable("threads")
            .set({ accessMode: "approval-required" })
            .where("id", "=", run.threadId)
            .execute();
          expect(JSON.stringify(await invoke(change, requestId))).toMatch(/changed/u);
          expect(fake.received("act")).toBe(2);
        }
      } finally {
        await world.close();
      }
    },
  );

  it("computer REPL read access observes and rebinds a phone tab while refusing input", async () => {
    const world = await createWorld(database, { phone: true });
    try {
      const run = await world.startRun("Read phone through code");
      const gateway = await world.gateway(run);
      const fake = await replPhone(world, gateway, "read");
      const result = await gateway.call("computer_use", {
        code: 'const p=await phone("Pixel 8"); await p.observe(); await p.tap(1)',
      });
      expect(result.isError).toBe(true);
      expect(
        result.content
          .filter((row) => row.type === "text")
          .map((row) => row.text)
          .join("\n"),
      ).toContain("read-write access");
      expect(fake.received("act")).toBe(0);
      const tabs = await world.tabStore.snapshot(world.owner.userId);
      const [phoneTab] = tabs.rows;
      if (!phoneTab) throw new Error("Missing existing phone tab");
      await database
        .updateTable("runs")
        .set({ accessMode: "approval-required" })
        .where("id", "=", run.runId)
        .execute();
      const rebound = await gateway.call("computer_use", {
        code: `globalThis.readPhone=await tab(${JSON.stringify(phoneTab.id)}); await readPhone.observe(); return readPhone.tabId`,
      });
      expect(rebound.isError, JSON.stringify(rebound)).toBeUndefined();
      expect(text(rebound)).toContain(JSON.stringify(phoneTab.id));
      expect(await world.tabStore.snapshot(world.owner.userId)).toEqual(tabs);
      expect((await gateway.call("computer_use", { code: "await readPhone.tap(1)" })).isError).toBe(
        true,
      );
      expect(fake.received("act")).toBe(0);
      const [row] = await world.platform.listCallableTools({
        ownerUserId: world.owner.userId,
        threadId: run.threadId,
      });
      if (!row) throw new Error("Missing callable phone");
    } finally {
      await world.close();
    }
  });

  it("computer REPL refuses overlap and busy, cancels a stalled mutation without retry and fences Run end", async () => {
    const world = await createWorld(database, { phone: true });
    let resume = () => {};
    try {
      const run = await world.startRun("Cancel phone code");
      const gateway = await world.gateway(run);
      const fake = await replPhone(world, gateway);
      expect(
        (
          await gateway.call("computer_use", {
            code: 'globalThis.p=await phone("Pixel 8"); await p.observe()',
          })
        ).isError,
      ).toBeUndefined();
      fake.gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const cancellation = new AbortController();
      const pending = gateway.call("computer_use", { code: "await p.tap(1)" }, cancellation.signal);
      await fake.reached("act");
      expect(fake.received("act")).toBe(1);
      expect((await gateway.call("computer_use", { code: "return 2" })).isError).toBe(true);
      const competitor = await world.gateway(await world.startRun("Competing phone code"));
      const busy = await competitor.call("computer_use", {
        code: 'const p=await phone("Pixel 8"); await p.observe()',
      });
      expect(busy.isError).toBe(true);
      expect(
        busy.content
          .filter((row) => row.type === "text")
          .map((row) => row.text)
          .join("\n"),
      ).toContain("in_use:");
      cancellation.abort();
      const cancelled = await pending;
      expect(cancelled.isError).toBe(true);
      expect(cancelled).toMatchObject({
        structuredContent: {
          error: { code: "outcome_unknown", next: "Observe before repeating an effectful call." },
        },
      });
      resume();
      await vi.waitFor(async () => {
        const rows = await database
          .selectFrom("toolCalls")
          .select("output")
          .where("runId", "=", run.runId)
          .where("origin", "=", "host-computer")
          .where("status", "=", "completed")
          .execute();
        expect(rows).toHaveLength(3);
        expect(JSON.stringify(rows)).toContain("This step was cancelled.");
      });
      expect(fake.received("act")).toBe(1);
      await world.platform.devices.endComputerRun(run.runId);
      expect((await gateway.call("computer_use", { code: "return 3" })).isError).toBe(true);
    } finally {
      resume();
      await world.close();
    }
  });

  it.each(["MCP cancellation", "Run end"] as const)(
    "computer REPL audit settlement preserves partial receipts after %s without resuming the guest",
    async (termination) => {
      const passwords = {
        validateLease: () => true,
        seal: vi.fn<
          NonNullable<ConstructorParameters<typeof ComputerUseService>[0]["passwords"]>["seal"]
        >(async (input) => ({
          type: "login.seal.result",
          status: "sealed",
          envelope: {
            binding: input.binding,
            senderPublicKey: input.receiver.publicKey,
            salt: "A".repeat(43),
            nonce: "A".repeat(16),
            ciphertext: "",
            tag: "A".repeat(22),
          },
        })),
      };
      const world = await createWorld(database, { passwords });
      const abort = new AbortController();
      let resume = () => {};
      let ending: Promise<void> | undefined;
      try {
        const run = await world.startRun("Retain cancelled action audit");
        const gateway = await world.gateway(run);
        await gateway.call("access_request", {
          ask: { kind: "app", computerId: world.macId, app: "Notes", access: "read-write" },
          reason: "Audit partial actions",
        });
        const [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
        if (!setup) throw new Error("Missing approval");
        await world.approveOnMac(setup);
        expect(
          (
            await gateway.call("computer_use", {
              code: 'globalThis.w=await (await app("Notes")).window(); await w.observe()',
            })
          ).isError,
        ).toBeUndefined();
        world.fakeMac.partialActGate = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const saved = termination === "Run end";
        const loginRef = `lgn_${"a".repeat(32)}`;
        world.fakeMac.partialReceipt = saved
          ? 'Typed "secret-not-in-transcript"'
          : "Clicked element 1";
        const first = saved
          ? { type: "type", text: { loginRef, field: "password" } }
          : { type: "click", target: { index: 1 } };
        const pending = gateway.call(
          "computer_use",
          {
            code: `await w.act(${JSON.stringify([first, { type: "key", keys: "cmd+s" }])}); print("guest-resumed")`,
          },
          abort.signal,
        );
        await vi.waitFor(() => expect(world.fakeMac.completedActions).toBe(1));
        const started = (await computerCalls(database, run.runId)).find(
          (call) => call.tool?.name === "computer.act",
        );
        if (!started) throw new Error("Missing admitted batch");
        if (termination === "MCP cancellation") abort.abort();
        else ending = world.platform.devices.endComputerRun(run.runId);
        const cancelled = await pending;
        expect(cancelled.isError).toBe(true);
        if (termination === "MCP cancellation")
          expect(cancelled).toMatchObject({
            structuredContent: {
              error: {
                code: "outcome_unknown",
                next: "Observe before repeating an effectful call.",
              },
            },
          });
        ending ??= world.platform.devices.endComputerRun(run.runId);
        const operation = () =>
          database
            .selectFrom("toolCalls")
            .selectAll()
            .where("id", "=", started.id)
            .executeTakeFirstOrThrow();
        expect(await operation()).toMatchObject({ status: "open", output: null });
        resume();
        await ending;
        const completed = await operation();
        const receipt = saved ? "Typed saved password" : "Clicked element 1";
        expect(completed).toMatchObject({
          status: "completed",
          isError: true,
          output: { text: `${receipt}, then stopped. This step was cancelled.\n${receipt}` },
        });
        const calls = await computerCalls(database, run.runId);
        expect(JSON.stringify(calls)).not.toContain("secret-not-in-transcript");
        expect(JSON.stringify(calls)).not.toContain(loginRef);
        expect(JSON.stringify(cancelled)).not.toContain("guest-resumed");
        expect(JSON.stringify(cancelled)).not.toContain(receipt);
        expect(world.fakeMac.actReceivedCount).toBe(1);
        expect(world.computerUse.sessionsForRunner(world.macId)).toEqual([]);
        const dir = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
        if (dir) {
          await mkdir(dir, { recursive: true });
          await writeFile(
            path.join(dir, `audit-${saved ? "run-end" : "mcp"}.json`),
            JSON.stringify({ cancelled, completed }, null, 2),
          );
        }
      } finally {
        abort.abort();
        resume();
        await ending;
        await world.close();
      }
    },
  );

  it("computer REPL Stop during sleep fences caught errors and future calls", async () => {
    const world = await createWorld(database, { phone: true });
    try {
      const run = await world.startRun("Stop sleeping code");
      const gateway = await world.gateway(run);
      const fake = await replPhone(world, gateway);
      expect(
        (
          await gateway.call("computer_use", {
            code: 'globalThis.p=await phone("Pixel 8"); await p.observe()',
          })
        ).isError,
      ).toBeUndefined();
      const pending = gateway.call("computer_use", {
        code: "await sleep(100); try{await p.tap(1)}catch(e){print(e.code)}; await p.tap(1)",
      });
      fake.stopFromPhone();
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(
        result.content
          .filter((row) => row.type === "text")
          .map((row) => row.text)
          .join("\n"),
      ).toContain("stopped-by-user");
      expect(fake.received("act")).toBe(0);
      expect(
        (
          await gateway.call("computer_use", {
            code: 'const p=await phone("Pixel 8"); await p.observe()',
          })
        ).isError,
      ).toBe(true);
    } finally {
      await world.close();
    }
  });

  it("computer REPL Stop interrupts a stalled operation and keeps later calls fenced", async () => {
    const world = await createWorld(database, { phone: true });
    let resume = () => {};
    try {
      const run = await world.startRun("Stop stalled phone input");
      const gateway = await world.gateway(run);
      const fake = await replPhone(world, gateway);
      expect(
        (
          await gateway.call("computer_use", {
            code: 'globalThis.p=await phone("Pixel 8"); await p.observe()',
          })
        ).isError,
      ).toBeUndefined();
      fake.gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const pending = gateway.call("computer_use", { code: "await p.tap(1)" });
      await fake.reached("act");
      expect(fake.received("act")).toBe(1);
      fake.stopFromPhone();
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("stopped-by-user");
      expect(
        (
          await gateway.call("computer_use", {
            code: "try{await p.observe()}catch(e){print(e.code)};await p.observe()",
          })
        ).isError,
      ).toBe(true);
      expect(fake.received("act")).toBe(1);
    } finally {
      resume();
      await world.close();
    }
  });

  it("computer REPL seals saved-login typing and records only sanitized receipts", async () => {
    const passwords = {
      validateLease: () => true,
      seal: vi.fn<
        NonNullable<ConstructorParameters<typeof ComputerUseService>[0]["passwords"]>["seal"]
      >(async (input) => ({
        type: "login.seal.result",
        status: "sealed",
        envelope: {
          binding: input.binding,
          senderPublicKey: input.receiver.publicKey,
          salt: "A".repeat(43),
          nonce: "A".repeat(16),
          ciphertext: "",
          tag: "A".repeat(22),
        },
      })),
    };
    const world = await createWorld(database, { passwords });
    try {
      const run = await world.startRun("Type a saved login");
      const gateway = await world.gateway(run);
      await gateway.call("access_request", {
        ask: { kind: "app", computerId: world.macId, app: "Notes", access: "read-write" },
        reason: "Type a saved login",
      });
      const [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
      if (!setup) throw new Error("Missing approval");
      await world.approveOnMac(setup);
      const loginRef = `lgn_${"a".repeat(32)}`;
      const result = await gateway.call("computer_use", {
        code: `const a=await app("Notes");const w=await a.window("${windowIds[0]}");await w.observe();await w.type({loginRef:"${loginRef}",field:"password"})`,
      });
      expect(result.isError, JSON.stringify(result)).toBeUndefined();
      expect(JSON.stringify(result)).toContain("Typed saved password");
      expect(passwords.seal).toHaveBeenCalledTimes(1);
      const frame = world.fakeMac.frames.find((frame) => frame.operation === "act");
      expect(frame?.params.actions).toMatchObject([
        { type: "type", text: { sealed: expect.any(Object) } },
      ]);
      expect(JSON.stringify(frame)).not.toContain(loginRef);
      const rows = await database
        .selectFrom("toolCalls")
        .select(["arguments", "output"])
        .where("runId", "=", run.runId)
        .where("origin", "=", "host-computer")
        .execute();
      expect(JSON.stringify(rows)).not.toContain(loginRef);
      expect(JSON.stringify(rows)).toContain("Typed saved password");
    } finally {
      await world.close();
    }
  });

  it("computer REPL writes repeatable shared-app surface evidence through one session", async () => {
    const world = await createWorld(database);
    try {
      const run = await world.startRun("Observe Notes, Calendar, Notes");
      const gateway = await world.gateway(run);
      for (const app of ["Notes", "Calendar"]) {
        await gateway.call("access_request", {
          ask: { kind: "app", computerId: world.macId, app, access: "read" },
          reason: "Read app",
        });
        const [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
        if (!setup) throw new Error("Missing approval");
        await world.approveOnMac(setup);
      }
      world.imageGate.on = true;
      const result = await gateway.call("computer_use", {
        code: 'for(const name of ["Notes","Calendar","Notes"]){const a=await app(name);const w=await a.window();await w.observe({screenshot:true})}',
      });
      expect(result.isError, JSON.stringify(result)).toBeUndefined();
      expect(result.content.map((row) => row.type)).toEqual([
        "text",
        "image",
        "text",
        "image",
        "text",
        "image",
      ]);
      const observations = world.fakeMac.frames.filter((frame) => frame.operation === "observe");
      expect(observations.map((frame) => frame.app?.displayName)).toEqual([
        "Notes",
        "Calendar",
        "Notes",
      ]);
      expect(new Set(observations.map((frame) => frame.sessionId)).size).toBe(1);
      const artifactDirectory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
      if (artifactDirectory) {
        await mkdir(artifactDirectory, { recursive: true });
        await writeFile(
          path.join(artifactDirectory, "computer-app-surfaces.json"),
          JSON.stringify(
            { result, observations, sessions: world.computerUse.sessionsForRunner(world.macId) },
            null,
            2,
          ),
        );
      }
    } finally {
      await world.close();
    }
  }, 60000);

  it("computer REPL enforces code, text, slice, CPU and memory limits through MCP", async () => {
    const world = await createWorld(database);
    try {
      const run = await world.startRun("Bound computer programs");
      const gateway = await world.gateway(run);
      for (const code of [
        " ".repeat(65537),
        'print("x".repeat(524289))',
        "while(true){}",
        "const chunks=[]; for(let i=0;i<80;i++){chunks.push(new Uint8Array(1024*1024)); await sleep(0)}",
      ]) {
        const result = await gateway.call("computer_use", { code });
        expect(result.isError, code.slice(0, 80)).toBe(true);
      }
      const cpu = await gateway.call("computer_use", {
        code: "for(;;){let x=0; for(let i=0;i<200000;i++) x+=i; await sleep(0)}",
      });
      expect(cpu.isError).toBe(true);
      expect(JSON.stringify(cpu)).toContain("cpu-limit");
    } finally {
      await world.close();
    }
  }, 60000);

  it("computer REPL enforces its wall deadline while a script sleeps", async () => {
    // Domain time: the deadline passes only once the script is sleeping.
    const clock = new ManualClock();
    const sleeping = Promise.withResolvers<void>();
    const world = await createWorld(database, {
      computerReplTime: {
        clock,
        wait: (milliseconds, signal) => {
          sleeping.resolve();
          return clock.wait(milliseconds, signal);
        },
      },
    });
    try {
      const run = await world.startRun("Bound sleeping programs");
      const gateway = await world.gateway(run);
      const call = gateway.call("computer_use", {
        code: 'await sleep(100000); return "too late"',
      });
      await sleeping.promise;
      clock.advanceBy(100_000);
      const result = await call;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("100 second deadline");
      expect(JSON.stringify(result)).not.toContain('"too late"');
    } finally {
      await world.close();
    }
  }, 60000);

  it("computer REPL queues a fifth execution and evicts the least recently used idle context", async () => {
    const world = await createWorld(database);
    try {
      const gateways = [];
      for (let i = 0; i < 17; i++)
        gateways.push(await world.gateway(await world.startRun(`Resident computer context ${i}`)));
      const runs = await Promise.all(
        gateways.slice(0, 5).map((gateway) =>
          gateway.call("computer_use", {
            code: "const started=Date.now(); await sleep(500); return {started,finished:Date.now()}",
          }),
        ),
      );
      const intervals = runs.map(
        (result) => JSON.parse(text(result)) as { started: number; finished: number },
      );
      // MCP calls can finish live authorization in any order. The fifth script admitted to
      // the REPL must wait for one of the first four to finish.
      intervals.sort((a, b) => a.started - b.started);
      expect(intervals[4]!.started).toBeGreaterThanOrEqual(
        Math.min(...intervals.slice(0, 4).map((interval) => interval.finished)),
      );
      for (let i = 0; i < gateways.length; i++)
        expect(
          (await gateways[i]!.call("computer_use", { code: "globalThis.seed=1; return seed" }))
            .isError,
        ).toBeUndefined();
      expect(text(await gateways[0]!.call("computer_use", { code: "return typeof seed" }))).toBe(
        '"undefined"',
      );
    } finally {
      await world.close();
    }
  }, 180000);

  it("computer REPL revocation tears down globals and handles before the next call", async () => {
    const world = await createWorld(database, { phone: true });
    try {
      const run = await world.startRun("Revoke computer authority");
      const gateway = await world.gateway(run);
      await replPhone(world, gateway);
      expect(
        (
          await gateway.call("computer_use", {
            code: 'globalThis.p=await phone("Pixel 8"); globalThis.secretMarker=123; await p.observe()',
          })
        ).isError,
      ).toBeUndefined();
      const connection = await world.phoneConnection();
      const grant = (
        await world.persistence.listGrants({
          ownerUserId: world.owner.userId,
        })
      ).find((row) => row.connectionId === connection.id);
      if (!grant) throw new Error("Missing phone grant");
      await world.platform.devices.revokeGrant({
        grantId: grant.id,
        ownerUserId: world.owner.userId,

        requestId: "revoke-repl-phone",
      });
      expect(
        text(await gateway.call("computer_use", { code: "return [typeof p,typeof secretMarker]" })),
      ).toBe('["undefined","undefined"]');
      expect((await gateway.call("computer_use", { code: 'await phone("Pixel 8")' })).isError).toBe(
        true,
      );
    } finally {
      await world.close();
    }
  });

  it("computer REPL Macs bind exact windows, share snapshots across aliases, act without observing and project current windows", async () => {
    const world = await createWorld(database);
    try {
      const run = await world.startRun("Use Notes code");
      const gateway = await world.gateway(run);
      await gateway.call("access_request", {
        ask: { kind: "app", computerId: world.macId, app: "Notes", access: "read-write" },
        reason: "Write Notes",
      });
      const [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
      if (!setup) throw new Error("Missing Mac approval");
      await world.approveOnMac(setup);
      world.imageGate.on = true;
      const result = await gateway.call("computer_use", {
        code: `const a=await app("Notes"); print(await apps()); print(await a.windows()); const w=await a.window("${windowIds[1]}"); const alias=await a.window("${windowIds[1]}"); await Promise.all([w.observe({screenshot:true}),alias.click(1)]); await w.type("milk"); return "finished"`,
      });
      expect(result.isError, JSON.stringify(result)).toBeUndefined();
      const frames = world.fakeMac.frames.filter((frame) =>
        ["windows", "bind", "observe", "act"].includes(frame.operation),
      );
      expect(frames.map((frame) => frame.operation)).toEqual([
        "windows",
        "bind",
        "bind",
        "observe",
        "act",
        "act",
      ]);
      expect(
        frames.filter((frame) => frame.operation === "act").map((frame) => frame.params.snapshot),
      ).toEqual(["obs-1", "obs-1"]);
      expect(result.content.map((row) => row.type)).toEqual([
        "text",
        "text",
        "text",
        "image",
        "text",
        "text",
        "text",
      ]);
      expect(world.computerUse.sessionsForRunner(world.macId)[0]?.windows).toEqual([
        { appKey: apps.notes.bundleId.toLowerCase(), windowId: windowIds[1], title: "Work" },
      ]);
      const search = json(await gateway.call("computer_apps", { computerId: world.macId }));
      expect(JSON.stringify(search)).not.toContain("toolRef");
      const initialTabs = await world.tabStore.snapshot(world.owner.userId);
      expect(initialTabs.rows).toHaveLength(1);
      const nativeTab = initialTabs.rows[0]!;
      expect(nativeTab).toMatchObject({ kind: "window", windowId: windowIds[1], generation: 1 });
      expect((await world.tabs.get(world.owner.userId, nativeTab.id)).tabId).toBe(nativeTab.id);
      const rebound = await gateway.call("computer_use", {
        code: `const bound=await tab(${JSON.stringify(nativeTab.id)});await bound.observe();return [bound.tabId,bound.windowId,typeof bound.id]`,
      });
      expect(rebound.isError, JSON.stringify(rebound)).toBeUndefined();
      expect(text(rebound)).toContain(JSON.stringify([nativeTab.id, windowIds[1], "undefined"]));
      expect(
        world.fakeMac.frames.filter((frame) => frame.operation === "bind").at(-1)?.params,
      ).toEqual({ windowId: windowIds[1] });
      expect((await world.tabStore.snapshot(world.owner.userId)).rows).toEqual(initialTabs.rows);
      const viewed = await world.tabs.activate(
        world.owner.userId,
        nativeTab.id,
        "view-bound-window",
      );
      expect(viewed.viewer).toMatchObject({
        kind: "window",
        view: {
          state: "ready",
          target: { windowId: windowIds[1] },
          window: { windowId: windowIds[1] },
        },
      });
      const sessions = world.fakeMac.openSessions();
      await world.tabs.close(
        { kind: "person", ownerId: world.owner.userId },
        [nativeTab.id],
        "close-window-tab",
      );
      expect(await world.computerViews.list(world.owner.userId, world.macId)).toEqual([]);
      expect(world.fakeMac.openSessions()).toEqual(sessions);
      await world.tabs.reopen(
        { kind: "person", ownerId: world.owner.userId },
        nativeTab.id,
        "reopen-window-tab",
      );
      const nextView = await world.tabs.activate(
        world.owner.userId,
        nativeTab.id,
        "view-reopened-window",
      );
      expect(nextView.viewer).toMatchObject({
        kind: "window",
        view: { state: "ready", window: { windowId: windowIds[1] } },
      });
      if (viewed.viewer.kind !== "window" || nextView.viewer.kind !== "window")
        throw new Error("Expected window viewers");
      expect(nextView.viewer.view.viewId).not.toBe(viewed.viewer.view.viewId);
      await world.computerViews.closeTabViews(
        world.owner.userId,
        nativeTab.id,
        nativeTab.generation,
      );
      expect(await world.computerViews.list(world.owner.userId, world.macId)).toEqual([
        nextView.viewer.view,
      ]);
      const reopenedTabs = await world.tabStore.snapshot(world.owner.userId);
      await database
        .updateTable("runs")
        .set({ accessMode: "approval-required" })
        .where("id", "=", run.runId)
        .execute();
      const readOnly = await gateway.call("computer_use", {
        code: `globalThis.readWindow=await tab(${JSON.stringify(nativeTab.id)}); await readWindow.observe(); return readWindow.tabId`,
      });
      expect(readOnly.isError, JSON.stringify(readOnly)).toBeUndefined();
      expect(text(readOnly)).toContain(JSON.stringify(nativeTab.id));
      expect(await world.tabStore.snapshot(world.owner.userId)).toEqual(reopenedTabs);
      const code = "await readWindow.click(1)";
      const review = await gateway.call("computer_use", { code });
      expect(review, JSON.stringify(review)).toMatchObject({
        status: "pending",
      });
      const requestId = (
        await database
          .selectFrom("requests")
          .select("id")
          .where("originatingRunId", "=", run.runId)
          .where("status", "=", "pending")
          .executeTakeFirstOrThrow()
      ).id;
      expect(world.fakeMac.frames.filter(({ operation }) => operation === "act")).toHaveLength(2);
      await world.store.requests.answerPersonQuestion({
        requestId,
        expectedRevision: (await world.store.requests.revision(requestId))!,
        resolvedBy: world.owner.userId,
        response: { kind: "form", answers: { decision: ["deny"] } },
      });
      expect(
        JSON.stringify(await gateway.call("computer_use", { code, operationKey: requestId })),
      ).toMatch(/declined/u);
      expect(world.fakeMac.frames.filter(({ operation }) => operation === "act")).toHaveLength(2);

      const artifactDirectory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
      if (artifactDirectory) {
        await mkdir(artifactDirectory, { recursive: true });
        await writeFile(
          path.join(artifactDirectory, "computer-repl-mac.json"),
          JSON.stringify(
            { result, frames, sessions: world.computerUse.sessionsForRunner(world.macId) },
            null,
            2,
          ),
        );
      }
    } finally {
      await world.close();
    }
  });

  it("computer REPL phone observations inherit the call deadline and abort signal", async () => {
    let serviceNow = Date.now();
    const world = await createWorld(database, { phone: true, now: () => serviceNow });
    const cancellation = new AbortController();
    let resume = () => {};
    let pending: Promise<ToolResult> | undefined;
    try {
      const run = await world.startRun("Deadline-bound phone observation");
      const gateway = await world.gateway(run);
      const fake = await replPhone(world, gateway);
      // Move only the dispatch clock near the existing REPL deadline, without waiting 99 seconds.
      serviceNow = Date.now() + 99_000;
      fake.gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      pending = gateway.call(
        "computer_use",
        { code: 'await (await phone("Pixel 8")).observe()' },
        cancellation.signal,
      );
      await fake.reached("observe");
      expect(fake.received("observe")).toBe(1);
      const frame = fake.frames.find((frame) => frame.operation === "observe");
      expect(frame?.timeoutMs).toBeGreaterThan(0);
      expect(frame?.timeoutMs).toBeLessThanOrEqual(Date.now() + 100_000 - serviceNow);
      cancellation.abort();
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("cancelled");
      expect(fake.received("observe")).toBe(1);
    } finally {
      cancellation.abort();
      resume();
      await pending;
      await world.close();
    }
  });

  it("computer REPL Mac actions return only receipts, throw typed stops and preserve unsupported window sentences", async () => {
    const world = await createWorld(database);
    try {
      const run = await world.startRun("Mac guest result contract");
      const gateway = await world.gateway(run);
      await gateway.call("access_request", {
        ask: { kind: "app", computerId: world.macId, app: "Notes", access: "read-write" },
        reason: "Check action results",
      });
      const [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
      if (!setup) throw new Error("Missing approval");
      await world.approveOnMac(setup);
      const result = await gateway.call("computer_use", {
        code: 'globalThis.w=await (await app("Notes")).window(); await w.observe(); return [await w.click(1),await w.type("milk"),await w.key("cmd+s"),await w.setValue(1,"saved"),await w.scroll(1,"down"),await w.act([{type:"key",keys:"escape"}])]',
      });
      expect(result.isError, JSON.stringify(result)).toBeUndefined();
      const returned = result.content.at(-1);
      if (returned?.type !== "text") throw new Error("Missing returned JSON");
      expect(JSON.parse(returned.text)).toEqual([
        { performed: ["Clicked element 1"] },
        { performed: ['Typed "milk"'] },
        { performed: ["Performed key"] },
        { performed: ["Performed setValue"] },
        { performed: ["Performed scroll"] },
        { performed: ["Performed key"] },
      ]);
      world.fakeMac.actFailure = {
        code: "failed",
        message: "The button became unavailable.",
        performed: ["Clicked element 1"],
      };
      const stopped = await gateway.call("computer_use", {
        code: 'try {await w.act([{type:"click",target:{index:1}},{type:"key",keys:"cmd+s"}])} catch(error) {return {isComputerError:error instanceof ComputerError,code:error.code,message:error.message,performed:error.performed,leaked:["kind","observation","value","content","error"].filter(key=>key in error)}}',
      });
      const stoppedReturn = stopped.content.at(-1);
      if (stoppedReturn?.type !== "text") throw new Error("Missing typed error");
      expect(JSON.parse(stoppedReturn.text)).toEqual({
        isComputerError: true,
        code: "failed",
        message: "The button became unavailable.",
        performed: ["Clicked element 1"],
        leaked: [],
      });
      expect(world.fakeMac.actReceivedCount).toBe(7);
      world.fakeMac.windowGroupsSupported = false;
      const unsupported = await gateway.call("computer_use", {
        code: 'await (await app("Notes")).windows()',
      });
      expect(unsupported).toEqual(
        refusal("unsupported: This version of macOS cannot identify window groups."),
      );
    } finally {
      await world.close();
    }
  });

  it("computer REPL mixed Mac versions refuse before dispatch with the update sentence", async () => {
    const world = await createWorld(database);
    try {
      const run = await world.startRun("Mixed Mac version");
      const gateway = await world.gateway(run);
      await gateway.call("access_request", {
        ask: { kind: "app", computerId: world.macId, app: "Notes", access: "read" },
        reason: "Read Notes",
      });
      const [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
      if (!setup) throw new Error("Missing approval");
      await world.approveOnMac(setup);
      world.macVersion.value = 1;
      const result = await gateway.call("computer_use", {
        code: 'const a=await app("Notes"); await a.windows()',
      });
      expect(result.isError).toBe(true);
      expect(
        result.content
          .filter((row) => row.type === "text")
          .map((row) => row.text)
          .join("\n"),
      ).toContain(`update_required: ${mac} needs an Opensteer update.`);
      expect(world.fakeMac.frames.filter((frame) => frame.operation === "windows")).toEqual([]);
      const search = json(await gateway.call("computer_apps", { query: "Computer use" }));
      expect(macRow(search).computers[0]).toMatchObject({ blocked: { code: "update_required" } });
      expect(search.computers).toHaveLength(1);
    } finally {
      await world.close();
    }
  });

  it("computer REPL owner window transport is fenced, session-free and rejects offline or old computers", async () => {
    const world = await createWorld(database, { ownerViews: true });
    try {
      expect(await world.hub.ownerWindows(world.macId, apps.notes, { timeoutMs: 1000 })).toEqual([
        { windowId: windowIds[0], title: "Groceries", minimized: false, onScreen: true },
      ]);
      expect(world.fakeMac.openSessions()).toEqual([]);
      const cancellation = new AbortController();
      cancellation.abort();
      await expect(
        world.hub.ownerWindows(world.macId, apps.notes, {
          timeoutMs: 1000,
          signal: cancellation.signal,
        }),
      ).rejects.toMatchObject({ code: "failed" });
      world.fakeMac.detach();
      await expect(
        world.hub.ownerWindows(world.macId, apps.notes, { timeoutMs: 1000 }),
      ).rejects.toMatchObject({ code: "offline" });
      const old = new FakeMac(world.hub, world.macId, false);
      await old.attach();
      expect(world.hub.attached(old.stream.identity.runnerId)).toBe(true);
      await expect(
        world.hub.ownerWindows(world.macId, apps.notes, { timeoutMs: 1000 }),
      ).rejects.toMatchObject({ code: "incompatible-version" });
    } finally {
      await world.close();
    }
  });

  it("recovers accepted native latest place after immediate end and a real Host restart", async () => {
    const host = await startPrivateMachineHost(isolated.url);
    let nativeTabId: import("@opensteer/core").TabId | undefined;
    const notices = vi.spyOn(RealtimeHub.prototype, "sendToUsers");
    let restarted: Awaited<ReturnType<typeof createHostRuntime>> | null = null;
    const world = await createWorld(database, {
      ownerUserId: host.ownerId,
      // As the runtime wires it: presence is told by the tab the bind opened, never before.
      onPlaceActivity: (input) => host.runtime.browser.noteTabActivity(input),
      onTabUsed: (claims, tabId, title, target) => {
        nativeTabId = tabId;
        host.runtime.browser.beginRunTabPlace(
          claims.runId,
          claims.bindingGeneration,
        )({ tabId, title, site: null });
        world.computerUse.placeTabBound({
          runId: claims.runId,
          bindingGeneration: claims.bindingGeneration,
          deviceId: target.deviceId,
          windowId: target.windowId,
          tabId,
          title,
        });
      },
    });
    try {
      const run = await world.startRun("Remember Notes after finishing");
      const gateway = await world.gateway(run);
      await gateway.call("access_request", {
        ask: { kind: "app", computerId: world.macId, app: "Notes", access: "read-write" },
        reason: "Read Notes",
      });
      const [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
      if (!setup) throw new Error("Missing app approval");
      await world.approveOnMac(setup);
      expect(
        (
          await gateway.call("computer_use", {
            code: 'globalThis.w=await (await app("Notes")).window(); await w.observe()',
          })
        ).isError,
      ).toBeUndefined();
      // The first bind's presence is told by its new tab, not dropped before the row existed.
      expect(nativeTabId).toBeDefined();
      expect(
        notices.mock.calls.some(
          ([, notice]) =>
            notice.type === "host.place-activity" && notice.activity.tabId === nativeTabId,
        ),
      ).toBe(true);
      notices.mockClear();
      const store = new OpensteerStore(database);
      const started: PendingAgentEvent = {
        bindingGeneration: run.claims.bindingGeneration,
        environmentId: run.environmentId,
        threadId: run.threadId,
        runId: run.runId,

        ordinal: 1,
        emittedAt: new Date().toISOString(),
        type: "tool.started",
        data: {
          callId: "native-latest-act",
          arguments: { code: "await w.click(1)" },
          tool: { namespace: "opensteer.integrations", name: "computer_use" },
        },
      };
      const acted = await gateway.call("computer_use", { code: "await w.click(1)" });
      expect(acted.isError).toBeUndefined();
      // Native activity is published for its durable tab before any history read.
      expect(nativeTabId).toBeDefined();
      expect(
        notices.mock.calls.some(
          ([, notice]) =>
            notice.type === "host.place-activity" && notice.activity.tabId === nativeTabId,
        ),
      ).toBe(true);
      world.computerUse.closeForRun(run.runId);
      expect(
        notices.mock.calls.some(([, notice]) => notice.type === "host.place-activity-cleared"),
      ).toBe(true);
      await host.runtime.browser.drainRunPlaces(run.runId);
      const click = await database
        .selectFrom("toolCalls")
        .select(["integration", "completionOrder"])
        .where("runId", "=", run.runId)
        .where("origin", "=", "host-computer")
        .where(sql<boolean>`tool->>'name'='computer.click'`)
        .executeTakeFirstOrThrow();
      const subject = click.integration;
      expect(subject?.computerApp?.bundleId).toBe(apps.notes.bundleId);
      await store.commitRunnerEvent({
        environmentId: run.environmentId,
        runnerBootId: run.runnerBootId,
        runnerId: run.agentRunnerId,
        event: started,
      });
      const outer = await database
        .selectFrom("transcriptItems")
        .select("position")
        .where(
          "toolCallId",
          "=",
          database
            .selectFrom("toolCalls")
            .select("id")
            .where("runId", "=", run.runId)
            .where("callId", "=", started.data.callId),
        )
        .executeTakeFirstOrThrow();
      expect(BigInt(outer.position!)).toBeGreaterThan(BigInt(click.completionOrder!));
      const before = await store.latestRunPlace(run.runId);
      expect(before).toMatchObject({ tabId: nativeTabId, title: "Groceries" });
      await store.commitRunnerEvent({
        environmentId: run.environmentId,
        runnerBootId: run.runnerBootId,
        runnerId: run.agentRunnerId,
        event: {
          ...started,
          ordinal: 2,
          type: "tool.completed",
          data: { callId: "native-latest-act", isError: false, output: { text: text(acted) } },
        },
      });
      const described = await gateway.call("computer_apps", { computerId: world.macId });
      await store.commitRunnerEvent({
        environmentId: run.environmentId,
        runnerBootId: run.runnerBootId,
        runnerId: run.agentRunnerId,
        event: {
          ...started,
          ordinal: 3,
          type: "tool.started",
          data: {
            ...started.data,
            callId: "native-describe",
            tool: { namespace: "opensteer.integrations", name: "computer_apps" },
          },
        },
      });
      await store.commitRunnerEvent({
        environmentId: run.environmentId,
        runnerBootId: run.runnerBootId,
        runnerId: run.agentRunnerId,
        event: {
          ...started,
          ordinal: 4,
          type: "tool.completed",
          data: { callId: "native-describe", isError: false, output: { text: text(described) } },
        },
      });
      await store.commitRunnerEvent({
        environmentId: run.environmentId,
        runnerBootId: run.runnerBootId,
        runnerId: run.agentRunnerId,
        event: { ...started, ordinal: 5, type: "run.completed", data: { status: "completed" } },
      });
      await host.runtime.close();
      restarted = await createHostRuntime(host.config, { logger: { level: "error" } });
      if (restarted.kind !== "personal") throw new Error("Expected Personal Host");
      await restarted.listen();
      const cut = await readPersonalDetailSnapshot(restarted.store.database, {
        viewerId: host.ownerId,
        scope: { kind: "thread", threadId: run.threadId },
      });
      if (cut.kind !== "snapshot") throw new Error("Expected a task detail snapshot");
      const recovered = cut.snapshot.items.findLast((item) => item.kind === "place")?.place;
      expect(recovered).toEqual(before);
      expect(await restarted.store.latestRunPlace(run.runId)).toEqual(before);
      const directory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
      if (directory) {
        await mkdir(directory, { recursive: true });
        await writeFile(
          path.join(directory, "native-latest-restart.json"),
          JSON.stringify(
            {
              runId: run.runId,
              placeNotices: notices.mock.calls
                .map(([, notice]) => notice.type)
                .filter((type) => type.startsWith("host.place-activity")),
              before,
              recovered,
              subject,
            },
            null,
            2,
          ),
        );
      }
    } finally {
      notices.mockRestore();
      await world.close();
      await restarted?.close();
      await host.close();
    }
  }, 90_000);

  it("admits native references through Host authority and PostgreSQL without granting or stealing", async () => {
    const world = await createWorld(database, { phone: true });
    let closeHost: (() => Promise<void>) | null = null;
    try {
      const run = await world.startRun("Included places");
      const gateway = await world.gateway(run);
      await gateway.call("access_request", {
        ask: { kind: "app", computerId: world.macId, app: "Notes", access: "read" },
        reason: "Read included Notes",
      });
      let [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
      if (!setup) throw new Error("Missing app approval");
      await world.approveOnMac(setup);
      await gateway.call("access_request", {
        ask: { kind: "phone", computerId: world.phoneId, access: "read" },
        reason: "Read included phone",
      });
      [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
      if (!setup) throw new Error("Missing phone approval");
      await world.allowPhoneFromClient(setup);
      const places = new PlaceContextService({
        browser: {
          assertPagesUsable: async () => {
            throw new Error("Unexpected browser reference");
          },
        },
        computerUse: world.computerUse,
        connections: world.connections,
        integrations: world.platform,
        store: new OpensteerStore(database),
      });
      const content: ContentPart[] = [
        {
          type: "computer-app",
          machineId: DeviceIdSchema.parse(world.macId),
          app: apps.notes,
          name: mac,
        },
        {
          type: "phone",
          machineId: DeviceIdSchema.parse(world.phoneId!),
          display: "main",
          name: phone,
        },
      ];
      const scope = {
        ownerId: world.owner.userId,
        threadId: run.threadId,
      };
      const approvalsBefore = (
        await world.persistence.listComputerAppSetupRequests(world.owner.userId)
      ).map(({ id }) => id);
      await places.assertUsable({ ...scope, parts: content });
      const store = new OpensteerStore(database);
      const commands = new CommandService({
        store,
        admission: new KeyedAdmissionQueue({
          maxInFlight: 4,
          maxQueuedBytes: 4_000_000,
          maxQueuedCommands: 64,
        }),
        onExecutionQueued: () => undefined,
      });
      let capabilities = ["native-place-input-v1", "browser-page-input-v1"];
      const host = await createHostServer(
        hostServerTestDependencies({
          store,
          commands,
          placeContext: places,
          discovery: signHostDiscovery(generateKeyPairSync("ed25519"), {
            canonicalOrigin: "https://native-place.test",
            deploymentId: createId("deployment"),
            hostInstanceId: createId("hostInstance"),
            hostKey: { algorithm: "Ed25519" },
            deploymentShape: { kind: "personal" },
          }),
          authenticator: {
            authenticateSessionContext: async () => ({
              credentialKind: "header",
              surface: "canonical",
              session: {
                id: createId("authSession"),
                user: {
                  id: world.owner.userId,
                  disabledAt: null,
                  displayName: "Owner",
                  email: "owner@example.test",
                  emailVerified: true,
                  image: null,
                },
                createdAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                absoluteExpiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
            }),
          } as never,
          runners: {
            attachmentInputFailure: ({ content }: { content: readonly ContentPart[] }) =>
              placeInputFailure(content, capabilities),
          } as never,
        }),
      );
      closeHost = () => host.close();
      const send = (threadId: ThreadId, parts: ContentPart[], idempotencyKey: string) =>
        injectRpcRequest(host, "commands.dispatch", {
          type: "thread.sendMessage",
          content: parts,
          idempotencyKey,
          threadId,
        });
      const submission = {
        type: "thread.sendMessage",
        content,
        idempotencyKey: "native-place-message",
        threadId: run.threadId,
      };
      capabilities = [];
      const older = await injectRpcRequest(host, "commands.dispatch", submission);
      expect(older.statusCode, older.body).toBe(409);
      capabilities = ["native-place-input-v1", "browser-page-input-v1"];
      const response = await injectRpcRequest(host, "commands.dispatch", submission);
      expect(response.statusCode, response.body).toBe(200);
      const sent = response.json().data as Awaited<
        ReturnType<OpensteerStore["enqueueThreadInput"]>
      >;
      // A committed retry is acknowledged even if its Runner or target is now unavailable.
      capabilities = [];
      const replay = await injectRpcRequest(host, "commands.dispatch", submission);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().data).toMatchObject({
        wasDuplicate: true,
        message: { id: sent.message.id },
      });
      capabilities = ["native-place-input-v1", "browser-page-input-v1"];

      expect(sent.message.content).toEqual(content);
      expect(world.computerUse.sessionsForRunner(world.macId)).toEqual([]);
      expect(world.computerUse.sessionsForRunner(world.phoneId!)).toEqual([]);
      expect(
        (await world.persistence.listComputerAppSetupRequests(world.owner.userId)).map(
          ({ id }) => id,
        ),
      ).toEqual(approvalsBefore);
      const projected = resolvedInputParts(
        {
          author: sent.message.author,
          content: sent.message.content,
          createdAt: sent.message.createdAt,
          kind: "input",
          messageId: sent.message.id,
        },
        undefined,
      );
      expect(projected.body).toContain("com.apple.Notes");
      expect(projected.body).toContain(world.phoneId);
      for (const part of content) {
        await expect(
          places.assertUsable({ ...scope, ownerId: createId("user"), parts: [part] }),
        ).rejects.toMatchObject({ code: "forbidden" });
      }
      await expect(
        places.assertUsable({
          ...scope,
          parts: [
            {
              type: "phone",
              machineId: DeviceIdSchema.parse(world.phoneId!),
              name: phone,
              display: "other",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      const other = await world.startRun("Other task");
      await expect(
        places.assertUsable({
          ...scope,

          threadId: other.threadId,
          parts: content,
        }),
      ).resolves.toBeUndefined();
      const phoneLease = await world.computerUse.prepare(
        { ownerUserId: world.owner.userId, runnerId: world.phoneId!, runnerName: phone },
        run.claims,
      );
      await (
        await world.computerUse.sendObserve(
          phoneLease,
          { kind: "display", definitionId: "android-phone", access: "read" },
          false,
        )
      ).settle();
      await expect(
        places.assertUsable({ ...scope, threadId: other.threadId, parts: [content[1]!] }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(world.computerUse.sessionsForRunner(world.phoneId!)[0]?.runId).toBe(run.runId);
      await places.assertUsable({ ...scope, parts: content });
      // Those are what forwarding a place must prove. A person's message only names places:
      // its sender must own them, and the agent finds out at use whether it may use them.
      const unapproved: ContentPart = {
        type: "computer-app",
        machineId: DeviceIdSchema.parse(world.macId),
        app: apps.calendar,
        name: mac,
      };
      const elsewhere = await send(
        other.threadId,
        [...content, unapproved],
        "native-place-other-task-busy-unapproved",
      );
      expect(elsewhere.statusCode, elsewhere.body).toBe(200);
      expect(elsewhere.json().data).toMatchObject({
        message: { content: [...content, unapproved] },
      });
      expect(world.computerUse.sessionsForRunner(world.phoneId!).map((held) => held.runId)).toEqual(
        [run.runId],
      );
      expect(world.computerUse.sessionsForRunner(world.macId)).toEqual([]);
      expect(
        (await world.persistence.listComputerAppSetupRequests(world.owner.userId)).map(
          ({ id }) => id,
        ),
      ).toEqual(approvalsBefore);
      const stranger = await send(
        run.threadId,
        [{ type: "computer-app", machineId: createId("device"), app: apps.notes, name: mac }],
        "native-place-stranger",
      );
      expect(stranger.statusCode, stranger.body).toBe(403);
      const wrongDisplay = await send(
        run.threadId,
        [
          {
            type: "phone",
            machineId: DeviceIdSchema.parse(world.phoneId!),
            name: phone,
            display: "other",
          },
        ],
        "native-place-wrong-display",
      );
      expect(wrongDisplay.statusCode, wrongDisplay.body).toBe(400);
      // Forward the included Mac app to a real child; its scope is checked before it exists.
      const control = new ProductToolsTestClient({
        browserSources: {} as never,
        machineFullDiskAccess: {} as never,
        browser: {
          readablePlaces: async (_owner: unknown, references: unknown) => references,
        } as never,
        canRunHarness: () => true,
        commands,
        execution: personalTestExecution(store, world.owner),
        isEnvironmentConnected: () => true,
        store,
        placeContext: places,
        tokens: {
          authenticate: async () => ({ ...run.claims, aud: "opensteer-run-tools" }),
        } as never,
      });
      const appPart = content.find((part) => part.type === "computer-app")!;
      const delegated = await control.handle("test-token", {
        type: "thread.delegate",
        requestId: randomUUID(),
        message: "Read the included Notes app",
        title: "Read Notes",

        places: [appPart],
      });
      if (delegated.type !== "thread.delegate.result") throw new Error("Missing delegated child");
      const storedChild = await database
        .selectFrom("messages")
        .select("content")
        .where("id", "=", (await readToolRecords(store, delegated.result)).message!.id)
        .executeTakeFirstOrThrow();
      expect(storedChild.content).toEqual([
        { type: "text", text: "Read the included Notes app" },
        appPart,
      ]);
      await database
        .updateTable("threadInputs")
        .set({ state: "claimed", runId: run.runId })
        .where("messageId", "=", sent.message.id)
        .execute();
      await store.commitRunnerEvent({
        environmentId: run.environmentId,
        runnerBootId: run.runnerBootId,
        runnerId: run.agentRunnerId,
        event: {
          type: "message.injected",
          bindingGeneration: run.claims.bindingGeneration,
          emittedAt: new Date().toISOString(),
          environmentId: run.environmentId,
          ordinal: 1,
          runId: run.runId,
          threadId: run.threadId,
          data: { messageId: sent.message.id },
        },
      });
      const olderRead = await control.handle("test-token", {
        type: "thread.read",
        requestId: randomUUID(),
        taskId: run.threadId,
        limit: 100,
      });
      if (olderRead.type !== "thread.read.result") throw new Error("Missing thread read");
      expect(
        olderRead.items
          .flatMap((item) => item.places ?? [])
          .some((part) => part.type === "computer-app" || part.type === "phone"),
      ).toBe(false);
      await database
        .updateTable("runners")
        .set({
          capabilities: sql`${JSON.stringify(["filesystem", "native-place-input-v1"])}::jsonb`,
        })
        .where("id", "=", run.agentRunnerId)
        .execute();
      const capableRead = await control.handle("test-token", {
        type: "thread.read",
        requestId: randomUUID(),
        taskId: run.threadId,
        limit: 100,
      });
      if (capableRead.type !== "thread.read.result") throw new Error("Missing capable thread read");
      expect(capableRead.items.flatMap((item) => item.places ?? [])).toEqual(
        expect.arrayContaining(content),
      );
      expect(await store.hasHumanIncludedPlace(run.threadId, appPart)).toBe(true);
      await expect(
        store.commitRunnerEvent({
          environmentId: run.environmentId,
          runnerBootId: run.claims.runnerBootId,
          runnerId: run.agentRunnerId,
          event: {
            type: "assistant.message",
            bindingGeneration: run.claims.bindingGeneration,
            emittedAt: new Date().toISOString(),
            environmentId: run.environmentId,
            ordinal: 2,
            runId: run.runId,
            threadId: run.threadId,

            data: { messageId: createId("message"), content: [appPart] },
          },
        }),
      ).rejects.toMatchObject({ code: "bad_request" });

      await expect(
        control.handle("test-token", {
          type: "thread.delegate",
          requestId: randomUUID(),
          message: "Read unrelated Calendar",

          places: [{ type: "computer-app", machineId: world.macId, app: apps.calendar, name: mac }],
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      // Now the person includes Calendar here, which nothing can use yet: that proves where
      // the reference came from, never that the child may use it.
      expect(await store.hasHumanIncludedPlace(run.threadId, unapproved)).toBe(false);
      const unapprovedHere = await send(run.threadId, [unapproved], "native-place-unapproved");
      expect(unapprovedHere.statusCode, unapprovedHere.body).toBe(200);
      expect(await store.hasHumanIncludedPlace(run.threadId, unapproved)).toBe(true);
      await expect(
        control.handle("test-token", {
          type: "thread.delegate",
          requestId: randomUUID(),
          message: "Read the Calendar the person included",

          places: [unapproved],
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        control.handle("test-token", {
          type: "thread.message",
          requestId: randomUUID(),
          delivery: "queue",
          threadId: (await readToolRecords(store, delegated.result)).thread.id,
          content: [appPart],
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      // An offline Mac is the agent's to report, not a reason to refuse what the person said.
      world.fakeMac.detach();
      const offline = await send(run.threadId, [appPart], "native-place-offline-mac");
      expect(offline.statusCode, offline.body).toBe(200);
      await expect(places.assertUsable({ ...scope, parts: [appPart] })).rejects.toMatchObject({
        code: "conflict",
      });
      const directory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
      if (directory) {
        await mkdir(directory, { recursive: true });
        await writeFile(
          path.join(directory, "native-place-input.json"),
          JSON.stringify(
            {
              submitted: content,
              stored: sent.message.content,
              projected,
              personMessage: {
                admitted: ["other-task-scope", "busy-phone", "unapproved-app", "offline-mac"],
                refused: ["not-owned", "wrong-display", "older-runner"],
              },
              forwarding: {
                refused: [
                  "invisible",
                  "wrong-display",
                  "other-task-scope",
                  "busy-phone",
                  "unrelated-app",
                  "included-but-unusable-app",
                  "offline-mac",
                ],
              },
              createdSessionsAtAdmission: 0,
              olderRunner: {
                delegatedContent: (await readToolRecords(store, delegated.result)).message!.content,
                readContent: olderRead.items.map((item) => ({
                  text: item.text,
                  places: item.places,
                })),
              },
              capableRunnerRead: capableRead.items.map((item) => ({
                text: item.text,
                places: item.places,
              })),
            },
            null,
            2,
          ),
        );
      }
    } finally {
      await closeHost?.();
      await world.close();
    }
  });

  it("bounds durable tab-open replay while retaining each owner's successful identity placement", async () => {
    const world = await createWorld(database);
    try {
      const owner = world.owner.userId;
      const other = await world.store.createUser("Other replay owner");
      const runner = world.macId;
      const otherRunner = createId("runner");
      const tabId = BrowserSurfaceIdSchema.parse("surface-1");
      const makeBinding = (key: string, opened = true, caller = owner): BrowserTabOpenBinding => ({
        callerUserId: caller,
        idempotencyKey: key,
        requestFingerprint: "a".repeat(64),
        chosenSessionId: createBrowserSessionId(),
        browserStarted: false,
        initialPageOperationKey: key,
        outcome: opened ? { kind: "opened", tabId } : { kind: "pending" },
      });
      const seedHistorical = async (
        key: string,
        identityKey: string | null,
        opened = true,
        caller = owner,
        runnerId = runner,
        ageHours = 25,
      ) => {
        await world.database
          .insertInto("browserTabOpens")
          .values({
            ownerId: caller,
            idempotencyKey: key,
            binding: makeBinding(key, opened, caller),
            identityKey,
            runnerId,
            createdAt: new Date(Date.now() - ageHours * 3_600_000),
          })
          .execute();
      };
      // Explicit ordering makes the remembered preference deterministic even with equal DB timestamps.
      await seedHistorical("guest-old", "guest", true, owner, runner, 26);
      await seedHistorical("guest-latest", "guest", true, owner, otherRunner, 25);
      await seedHistorical("profile-latest", "profile-1", true, owner, runner, 25);
      await seedHistorical("pending-old", "guest", false, owner, runner, 25);
      await seedHistorical("session-old", null, true, owner, runner, 25);
      await seedHistorical("other-owner", null, true, other, runner, 25);
      const recent = makeBinding("recent-pending", false, owner);
      await world.store.bindBrowserTabOpen({
        binding: recent,
        identityKey: null,
        runnerId: runner,
      });
      const loadRows = () =>
        world.database
          .selectFrom("browserTabOpens")
          .selectAll()
          .where("ownerId", "=", owner)
          .orderBy("idempotencyKey")
          .execute();
      let rows: Awaited<ReturnType<typeof loadRows>> = [];
      await vi.waitFor(async () => {
        rows = await loadRows();
        expect(rows.map((row) => row.idempotencyKey)).toEqual([
          "guest-latest",
          "profile-latest",
          "recent-pending",
        ]);
      });
      expect(await world.store.getBrowserTabOpen(owner, "guest-old")).toBeNull();
      expect(await world.store.getBrowserTabOpen(owner, "recent-pending")).toEqual(recent);
      expect(await world.store.getBrowserTabOpen(other, "other-owner")).not.toBeNull();
      expect(await world.store.rememberedBrowserPlacement(owner, "guest")).toBe(otherRunner);
      expect(await world.store.rememberedBrowserPlacement(owner, "profile-1")).toBe(runner);
      const directory =
        process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR ??
        path.join(tmpdir(), "opensteer-owner-view-e2e");
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, "tab-open-retention.json"),
        JSON.stringify(
          { replayWindowHours: 24, rows, otherOwnerPreserved: true, preference: otherRunner },
          null,
          2,
        ),
      );
    } finally {
      await world.close();
    }
  });

  it("tells only the Mac's owner which apps an agent is acting in, and when it stops", async () => {
    const actingWindowMs = 600;
    const store = new OpensteerStore(database);
    const realtime = new RealtimeHub();
    const received = new Map<string, Record<string, unknown>[]>();
    const sink = (name: string): RealtimeSink => {
      received.set(name, []);
      return {
        close: () => undefined,
        id: name,
        send: async (message) => {
          received.get(name)?.push(message as unknown as Record<string, unknown>);
        },
      };
    };
    const world = await createWorld(database, { actingWindowMs, realtime });
    const stranger = await store.createUser("Not the Mac's owner");
    const release = (
      [
        [world.owner.userId, "owner-web"],
        [world.owner.userId, "owner-phone"],
        [stranger, "stranger"],
      ] as const
    ).map(([userId, name]) =>
      realtime.registerConnection({
        userId,
        sessionId: createId("authSession"),
        sink: sink(name),
        sync: { attached: true, wake: () => undefined } as unknown as PersonalSyncSocket,
      }),
    );
    const run = await world.startRun("Plan the week");
    const context = run.claims;
    const presence = (name: string) =>
      (received.get(name) ?? []).filter((message) => message.type === "host.computer-presence");
    try {
      let sessionId;
      const actedAt: Record<string, number> = {};
      for (const app of [apps.notes, apps.calendar]) {
        const sent = await observeMacWindow(world, context, app);
        actedAt[app.bundleId] = Date.now();
        sessionId = sent.sessionId;
      }
      if (!sessionId) throw new Error("No app session opened");
      await vi.waitFor(() =>
        expect(presence("owner-web").at(-1)).toEqual({
          sessions: [{ actingAppKeys: ["com.apple.ical", "com.apple.notes"], sessionId }],
          type: "host.computer-presence",
        }),
      );
      // The machines list says the same, so a client that rereads it agrees.
      expect(world.computerUse.sessionsForRunner(world.macId)).toEqual([
        expect.objectContaining({ actingAppKeys: ["com.apple.ical", "com.apple.notes"] }),
      ]);
      await vi.waitFor(
        () =>
          expect(presence("owner-web").at(-1)).toEqual({
            sessions: [{ actingAppKeys: [], sessionId }],
            type: "host.computer-presence",
          }),
        { timeout: actingWindowMs * 4 },
      );
      const quietAfterMs = Date.now() - actedAt[apps.calendar.bundleId]!;
      expect(quietAfterMs).toBeGreaterThanOrEqual(actingWindowMs);
      expect(presence("owner-phone")).toEqual(presence("owner-web"));
      expect(received.get("stranger")).toEqual([]);
      const artifactDirectory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
      if (artifactDirectory) {
        await mkdir(artifactDirectory, { recursive: true });
        await writeFile(
          path.join(artifactDirectory, "computer-acting-presence.json"),
          JSON.stringify(
            {
              runId: run.runId,
              sessionId,
              actingWindowMs,
              quietAfterMs,
              ownerWeb: presence("owner-web"),
              ownerPhone: presence("owner-phone"),
              stranger: received.get("stranger"),
            },
            null,
            2,
          ),
        );
      }
    } finally {
      for (const unregister of release) unregister();
      await world.close();
    }
  });

  it.each(["failed", "no-session"] as const)(
    "stops at once and for good, whatever the Mac answers (%s)",
    async (closeFailureCode) => {
      const world = await createWorld(database);
      const run = await world.startRun("Stop acknowledgement");
      const mac_ = { ownerUserId: world.owner.userId, runnerId: world.macId, runnerName: mac };
      const context = run.claims;
      const observe = await observeMacWindow(world, context);
      let release: () => void = () => undefined;
      world.fakeMac.closeGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      world.fakeMac.closeFailureCode = closeFailureCode;
      try {
        await expect(
          world.computerUse.stop(observe.sessionId, createId("user")),
        ).rejects.toMatchObject({ code: "unsupported" });
        // Stop completes before the Mac answers: the Host has taken the Run's
        // authority on the Mac back, and the session has left the list.
        await world.computerUse.stop(observe.sessionId, world.owner.userId);
        expect(world.computerUse.sessionsForRunner(world.macId)).toEqual([]);
        await vi.waitFor(() => expect(world.fakeMac.closeReceivedCount).toBe(1));
        await expect(world.computerUse.prepare(mac_, context)).rejects.toMatchObject({
          code: "stopped-by-user",
        });
        // Pressing Stop again, from anywhere, is harmless and sends nothing.
        await world.computerUse.stop(observe.sessionId, world.owner.userId);
        await world.platform.devices.computerAppApprovals.stopComputerUseSession({
          actorUserId: world.owner.userId,
          sessionId: observe.sessionId,
        });
        release();
        await vi.waitFor(() =>
          expect(world.fakeMac.closeCompletedCount).toBe(world.fakeMac.closeReceivedCount),
        );
        expect(world.fakeMac.closeReceivedCount).toBe(1);
        await expect(world.computerUse.prepare(mac_, context)).rejects.toMatchObject({
          code: "stopped-by-user",
        });
        // A close the Mac did not take is told again on the minute sweep until
        // it answers; one it answered, even as already gone, is not repeated.
        world.fakeMac.closeFailureCode = null;
        world.computerUse.sweep();
        const expected = closeFailureCode === "failed" ? 2 : 1;
        await vi.waitFor(() => expect(world.fakeMac.closeReceivedCount).toBe(expected));
        world.computerUse.sweep();
        await vi.waitFor(() =>
          expect(world.fakeMac.closeCompletedCount).toBe(world.fakeMac.closeReceivedCount),
        );
        expect(world.fakeMac.closeReceivedCount).toBe(expected);
      } finally {
        release();
        world.fakeMac.closeGate = null;
        await world.close();
      }
    },
  );

  it("has nothing to stop when this Host has no computer-use service", async () => {
    const world = await createWorld(database, { withoutComputerUse: true });
    try {
      await expect(
        world.platform.devices.computerAppApprovals.stopComputerUseSession({
          actorUserId: world.owner.userId,
          sessionId: ComputerUseSessionIdSchema.parse(`cus_${randomUUID()}`),
        }),
      ).resolves.toBeUndefined();
    } finally {
      await world.close();
    }
  });

  it("a Run learns nothing installed on a Mac whose Let agents use switch is off", async () => {
    const world = await createWorld(database);
    try {
      const run = await world.startRun("Switched off");
      const gateway = await world.gateway(run);
      await sql`update devices set access_policy = access_policy || '{"use": true, "apps": true}'::jsonb,
        access_policy_revision = access_policy_revision + 1 where id = ${world.macId}`.execute(
        database,
      );
      expect(json(await gateway.call("computer_apps", { computerId: world.macId }))).toMatchObject({
        total: 4,
      });
      await sql`update devices set access_policy = access_policy || '{"use": false}'::jsonb,
        access_policy_revision = access_policy_revision + 1 where id = ${world.macId}`.execute(
        database,
      );
      const sent = world.fakeMac.frames.length;
      const result = await gateway.call("computer_apps", { computerId: world.macId });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("com.apple.Notes");
      // Refused in the admission turn, before any frame left for the Mac.
      expect(world.fakeMac.frames.slice(sent).map((frame) => frame.operation)).not.toContain(
        "installed_apps",
      );
    } finally {
      await world.close();
    }
  });

  it("asks on the Mac, continues into computer code, observes, acts, meets busy and Stop", async () => {
    const world = await createWorld(database);
    const runA = await world.startRun("Shopping list");
    const a = await world.gateway(runA);

    // Initialization carries no duplicate instructions; discovery carries shared guidance.
    expect(mcp.instructions).toBeUndefined();

    // 1. Search without computerId: the catalog row names the Mac and the next step.
    const catalog = json(await a.call("computer_apps", { query: "Computer use" }));
    const row = catalog;
    expect(row).toMatchObject({
      computers: [{ computerId: world.macId, name: mac, apps: [] }],
    });

    // 2. Search with computerId: installed apps, each with its own next step.
    const installed = json(await a.call("computer_apps", { computerId: world.macId }));
    expect(installed).toMatchObject({ total: 4, nextCursor: null });
    expect(JSON.stringify(installed)).not.toContain("teamId");
    expect(JSON.stringify(installed)).not.toContain("iconPng");
    const page = json(
      await a.call("computer_apps", { computerId: world.macId, limit: 2, cursor: "1" }),
    );
    expect(page).toMatchObject({
      total: 4,
      nextCursor: "3",
      computer: { apps: expect.any(Array) },
    });
    expect(page.computer.apps).toHaveLength(2);
    expect(installed.computer.apps).toContainEqual({
      name: "Notes",
      bundleId: "com.apple.Notes",
      blocked: expect.objectContaining({ code: "access_required" }),
    });
    const filtered = json(
      await a.call("computer_apps", { computerId: world.macId, query: "note", limit: 1 }),
    );
    expect(filtered).toMatchObject({
      total: 1,
      nextCursor: null,
      computer: { apps: [{ name: "Notes" }] },
    });

    // 3. Request under ask: pending, and the Mac is told to review it now.
    const pending = await a.call("access_request", {
      ask: { kind: "app", computerId: world.macId, app: "Notes", access: "read-write" },
      reason: "Add the groceries to the shared list.",
    });
    expect(pending.isError).toBeUndefined();
    const pendingBody = json(pending);
    expect(pendingBody).toMatchObject({
      kind: "computer.app.access",
      status: "pending",
      replayed: false,
      next: expect.stringContaining("Nothing is granted until they answer"),
    });
    const [setup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
    expect(setup).toMatchObject({
      app: apps.notes,
      reason: "Add the groceries to the shared list.",
      threadTitle: "Shopping list",
    });
    await vi.waitFor(() => expect(world.fakeMac.reviews).toEqual([setup!.id]));

    // Discovery reports pending access while the owner has not answered.
    const waiting = json(await a.call("computer_apps", { computerId: world.macId }));
    expect(waiting.computer.apps.find(({ name }: { name: string }) => name === "Notes")).toEqual({
      name: "Notes",
      bundleId: "com.apple.Notes",
      blocked: expect.objectContaining({ code: "access_pending" }),
    });

    // 4. The person allows it on the Mac, which signs and consumes the request.
    await world.approveOnMac(setup!);
    const fulfilled = await world.requestById(pendingBody.requestId);
    expect(fulfilled.status).toBe("fulfilled");

    // 5. The continuation names the app selector the model will use.
    const approved = json(await a.call("computer_apps", { computerId: world.macId }));
    const notes = approved.computer.apps.find(({ name }: { name: string }) => name === "Notes");
    expect(notes).toEqual({
      name: "Notes",
      bundleId: "com.apple.Notes",

      access: "read-write",
    });
    expect(await continuationMessage(fulfilled, inventorySource(world.platform))).toBe(
      `Request ${fulfilled.id} was fulfilled. Notes on ${mac} is ready. Use app("Notes", {computer:"Alex's Mac"}) in computer_use.`,
    );

    expect(notes).not.toHaveProperty("toolRefs");
    expect(notes).not.toHaveProperty("next");
    const [legacy] = await world.platform.listCallableTools({
      ownerUserId: world.owner.userId,

      threadId: runA.threadId,
    });
    if (!legacy) throw new Error("Missing internal authority row");

    // 6. Observe the bound window, without an image-capable engine and then with one.
    const observed = await a.call("computer_use", {
      code: 'globalThis.w=await (await app("Notes", {computer:"Alex\'s Mac"})).window(); await w.observe({screenshot:true})',
    });
    expect(observed.structuredContent).toBeUndefined();
    expect(observed.isError).toBeUndefined();
    const firstText = `Looked at Notes\nObservation obs-1 of Notes (Groceries) — 2 elements. Screenshot 1200×900 px; all coordinates are screenshot pixels.\n${tree}\nWindows: [{"windowId":"${windowIds[0]}","title":"Groceries","current":true},{"windowId":"${windowIds[1]}","title":"Work","current":false}]\nScreenshot unavailable in this engine.`;
    expect(observed.content).toEqual([{ type: "text", text: firstText }]);
    world.imageGate.on = true;
    const pictured = await a.call("computer_use", { code: "await w.observe({screenshot:true})" });
    expect(pictured.content).toEqual([
      {
        type: "text",
        text: firstText
          .replace("obs-1", "obs-2")
          .replace("\nScreenshot unavailable in this engine.", ""),
      },
      {
        _meta: { "codex/imageDetail": "original" },
        type: "image",
        data: Buffer.from("image-2").toString("base64"),
        mimeType: "image/jpeg",
      },
    ]);

    // 7. A batch uses the latest per-window snapshot and does not observe after acting.
    const acted = await a.call("computer_use", {
      code: 'await w.act([{type:"click",target:{index:1}},{type:"type",text:"Milk"}])',
    });
    expect(acted.isError).toBeUndefined();
    expect(text(acted)).toBe('Clicked element 1\nTyped "Milk"');
    expect(
      world.fakeMac.frames
        .filter((frame) => ["bind", "observe", "act"].includes(frame.operation))
        .map((frame) => frame.operation),
    ).toEqual(["bind", "observe", "observe", "act"]);
    expect(world.fakeMac.frames.at(-1)?.params).toMatchObject({ snapshot: "obs-2" });
    world.fakeMac.invalidateSnapshots();
    expect(await a.call("computer_use", { code: 'await w.key("cmd+s")' })).toEqual(
      refusal("stale-observation: Observe this window again."),
    );
    expect(
      await a.call("computer_use", {
        code: `const unseen=await (await app("Notes")).window("${windowIds[1]}"); await unseen.key("cmd+s")`,
      }),
    ).toEqual(refusal("stale-observation: Observe this window first."));
    expect(
      text(await a.call("computer_use", { code: "await w.observe({screenshot:true})" })),
    ).toContain("Observation obs-3");

    // 8. A second task finds the app held without seeing the holding task's title.
    const runB = await world.startRun("Weekly review");
    const b = await world.gateway(runB);
    const held = json(await b.call("computer_apps", { computerId: world.macId }));
    expect(held.computer.apps.find(({ name }: { name: string }) => name === "Notes")).toMatchObject(
      {
        blocked: expect.objectContaining({
          code: "in_use",
          message: `Notes on ${mac} is in use by another task.`,
        }),
      },
    );
    expect(await b.call("computer_use", { code: 'await (await app("Notes")).window()' })).toEqual(
      refusal(`in_use: Notes on ${mac} is in use by another task.`),
    );

    // 9. Stop on the Mac ends every session there; the next call says so.
    world.fakeMac.stopFromPill();
    await vi.waitFor(() => expect(world.computerUse.sessionsForRunner(world.macId)).toEqual([]));
    expect(await a.call("computer_use", { code: "await w.observe()" })).toEqual(
      refusal(`stopped-by-user: Computer use was stopped for this task on ${mac}.`),
    );
    expect(world.fakeMac.openSessions()).toEqual([]);
    await world.close();
  });

  it("keeps every Thread waiting on one approval per app, widening it rather than declining anyone", async () => {
    const world = await createWorld(database);
    const runA = await world.startRun("Shopping list");
    const runB = await world.startRun("Weekly review");
    const a = await world.gateway(runA);
    const b = await world.gateway(runB);
    const ask = async (
      gateway: typeof a,
      app: string,
      access: "read" | "read-write",
    ): Promise<string> => {
      const body = json(
        await gateway.call("access_request", {
          ask: { kind: "app", app, access },
          reason: `Use ${app}.`,
        }),
      );
      expect(body).toMatchObject({ kind: "computer.app.access", status: "pending" });
      return body.requestId;
    };
    const approvalFor = async (app: string) => {
      const rows = (
        await world.persistence.listComputerAppSetupRequests(world.owner.userId)
      ).filter((row) => row.app?.displayName === app);
      expect(rows).toHaveLength(1);
      return rows[0]!;
    };
    const linkedTo = async (requestId: string) => {
      const request = await world.requestById(requestId);
      if (request.payload.kind !== "computer.app.access") throw new Error("Not an app Request");
      return { status: request.status, setupRequestId: request.payload.setupRequestId };
    };

    // A wider ask first: the narrower one joins it, and nobody is declined.
    const notesA = await ask(a, "Notes", "read-write");
    const notesApproval = await approvalFor("Notes");
    const notesB = await ask(b, "Notes", "read");
    expect(await approvalFor("Notes")).toEqual(notesApproval);
    expect(await linkedTo(notesA)).toEqual({ status: "pending", setupRequestId: notesApproval.id });
    expect(await linkedTo(notesB)).toEqual({ status: "pending", setupRequestId: notesApproval.id });

    // A narrower ask first: the approval widens under a new id, still naming the first task.
    const calendarA = await ask(a, "Calendar", "read");
    const narrow = await approvalFor("Calendar");
    const calendarB = await ask(b, "Calendar", "read-write");
    const widened = await approvalFor("Calendar");
    expect(widened).toMatchObject({
      access: "read-write",
      threadId: runA.threadId,
      threadTitle: "Shopping list",
      reason: "Use Calendar.",
    });
    expect(widened.id).not.toBe(narrow.id);
    expect(await linkedTo(calendarA)).toEqual({ status: "pending", setupRequestId: widened.id });
    expect(await linkedTo(calendarB)).toEqual({ status: "pending", setupRequestId: widened.id });
    await vi.waitFor(() => expect(world.fakeMac.reviews).toContain(widened.id));
    // The narrow approval is gone, so a signature taken over it consumes nothing.
    await expect(world.approveOnMac(narrow)).rejects.toThrow();

    // One Allow each fulfils every Thread waiting on it, with a usable app selector.
    await world.approveOnMac(notesApproval);
    await world.approveOnMac(widened);
    for (const [requestId, app] of [
      [notesA, "Notes"],
      [notesB, "Notes"],
      [calendarA, "Calendar"],
      [calendarB, "Calendar"],
    ] as const) {
      const request = await world.requestById(requestId);
      expect(request.status).toBe("fulfilled");
      expect(await continuationMessage(request, inventorySource(world.platform))).toBe(
        `Request ${requestId} was fulfilled. ${app} on ${mac} is ready. Use app(${JSON.stringify(app)}, {computer:${JSON.stringify(mac)}}) in computer_use.`,
      );
    }
    // Both Threads share the wider personal grant, independent of ask order.
    const callable = await world.platform.listCallableTools({
      ownerUserId: world.owner.userId,

      threadId: runA.threadId,
    });
    for (const app of ["Notes", "Calendar"]) {
      const connection = await world.connectionFor(app);
      expect(
        callable
          .filter((row) => row.grant.connectionId === connection.id)
          .map((row) => row.tool.name),
      ).toContain("act");
    }

    // One Don't allow on the Mac declines every Thread waiting on it.
    const textEditA = await ask(a, "TextEdit", "read");
    const textEditB = await ask(b, "TextEdit", "read");
    await world.platform.devices.computerAppApprovals.cancelComputerAppSetup({
      requestId: (await approvalFor("TextEdit")).id,
      ownerUserId: world.owner.userId,
    });
    for (const requestId of [textEditA, textEditB]) {
      const request = await world.requestById(requestId);
      expect(request.status).toBe("declined");
      expect(await continuationMessage(request, inventorySource(world.platform))).toBe(
        `Request ${requestId} was declined by the user. Continue the task without TextEdit on ${mac} and do not request it again unless the user asks.`,
      );
    }
    await world.close();
  });

  it("approves automatically, never widens, blocks, keeps connections, and refuses offline and Trigger calls", async () => {
    const world = await createWorld(database);
    const runA = await world.startRun("Shopping list");
    const a = await world.gateway(runA);
    await a.call("access_request", {
      ask: { kind: "app", app: "Notes", access: "read-write" },
      reason: "Add the groceries.",
    });
    const [notesSetup] = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
    await world.approveOnMac(notesSetup!);

    // The Mac's owner turns on automatic approval there.
    await world.automaticOnMac();
    const catalog = json(await a.call("computer_apps", { query: "Computer use" }));
    expect(macRow(catalog)).toMatchObject({
      computers: [{ computerId: world.macId, apps: expect.any(Array) }],
    });

    // A new app is fulfilled in the same result and its handle works at once.
    const calendar = json(
      await a.call("access_request", {
        ask: { kind: "app", computerId: world.macId, app: "Calendar", access: "read-write" },
        reason: "Add the dentist appointment.",
      }),
    );
    expect(calendar).toMatchObject({
      computerId: world.macId,
      computer: mac,
      app: { displayName: "Calendar", bundleId: "com.apple.iCal" },
      kind: "computer.app.access",
      requestId: null,
      status: "fulfilled",
    });
    expect(
      text(
        await a.call("computer_use", {
          code: 'await (await (await app("Calendar")).window()).observe()',
        }),
      ),
    ).toMatch(/^Looked at Calendar\nObservation obs-\d+ of Calendar \(Groceries\) — 2 elements\./u);

    // More access than an approval holds is a prompt on the Mac, even now.
    const textEdit = json(
      await a.call("access_request", {
        ask: { kind: "app", app: "TextEdit", access: "read" },
        reason: "Read the draft.",
      }),
    );
    expect(textEdit).toMatchObject({
      kind: "computer.app.access",
      requestId: null,
      status: "fulfilled",
    });
    const reviews = world.fakeMac.reviews.length;
    const widen = json(
      await a.call("access_request", {
        ask: { kind: "app", app: "TextEdit", access: "read-write" },
        reason: "Fix the typo in the draft.",
      }),
    );
    expect(widen).toMatchObject({
      kind: "computer.app.access",
      status: "pending",
      next: expect.stringContaining("Nothing is granted until they answer"),
    });
    await vi.waitFor(() => expect(world.fakeMac.reviews).toHaveLength(reviews + 1));
    expect(await world.appAccess()).toMatchObject({ TextEdit: "read" });
    // The person declines it from anywhere; the thread is told to carry on without it.
    const { request: declined } =
      await world.platform.devices.computerAppApprovals.declineComputerAppAccess({
        requestId: widen.requestId,
        expectedRevision: (await world.store.requests.revision(widen.requestId))!,
        resolvedBy: world.owner.userId,
        response: { kind: "external", value: { decision: "declined" } },
      });
    expect(await continuationMessage(declined, inventorySource(world.platform))).toBe(
      `Request ${declined.id} was declined by the user. Continue the task without TextEdit on ${mac} and do not request it again unless the user asks.`,
    );
    expect(await world.appAccess()).toMatchObject({ TextEdit: "read" });
    // Declined elsewhere, so the Mac's panel for it closes: its next list no
    // longer holds it.
    const widenSetup = world.fakeMac.reviews.at(-1);
    await vi.waitFor(() => expect(world.fakeMac.waiting()).not.toContain(widenSetup));

    // The deny list and an unknown app answer in the Mac's own words.
    expect(
      await a.call("access_request", {
        ask: { kind: "app", app: "1Password", access: "read" },
        reason: "Find the Wi-Fi password.",
      }),
    ).toEqual(toolRefusal("invalid_input", "Opensteer does not operate password managers."));
    expect(
      await a.call("access_request", {
        ask: { kind: "app", app: "Photoshop", access: "read" },
        reason: "Crop the photo.",
      }),
    ).toEqual(toolRefusal("conflict", 'No app on this Mac is called "Photoshop".'));

    const readyCatalog = macRow(json(await a.call("computer_apps", { query: "Computer use" })));
    expect(readyCatalog.computers[0]!.apps).toContainEqual(
      expect.objectContaining({
        name: "Notes",
      }),
    );

    // Blocking keeps the connection, removes the tools, and refuses a new ask.
    await world.platform.devices.computerAppApprovals.blockComputerApp({
      connectionId: (await world.connectionFor("Calendar")).id,
      ownerUserId: world.owner.userId,
      requestId: "block-calendar",
    });
    expect(
      await a.call("access_request", {
        ask: { kind: "app", app: "Calendar", access: "read" },
        reason: "Look at the week.",
      }),
    ).toEqual(
      toolRefusal(
        "access_denied",
        `Calendar is blocked on ${mac}. The owner can unblock it from any Opensteer app.`,
      ),
    );
    expect(await a.call("computer_use", { code: 'await app("Calendar")' })).toEqual(
      refusal(`blocked_by_owner: Calendar on ${mac} is blocked by its owner.`),
    );
    const listing = json(await a.call("computer_apps", { computerId: world.macId }));
    expect(listing.computer.apps).toEqual([
      expect.objectContaining({
        name: "Notes",
      }),
      {
        name: "Calendar",
        bundleId: "com.apple.iCal",
        blocked: expect.objectContaining({ code: "blocked_by_owner" }),
      },
      expect.objectContaining({
        name: "TextEdit",
        access: "read",
      }),
      {
        name: "1Password",
        bundleId: "com.1password.1password",
        blocked: expect.objectContaining({ code: "access_required" }),
      },
    ]);

    // Turning automatic off pauses inherited approvals. Explicit approvals and blocks remain.
    await world.platform.devices.computerAppApprovals.setComputerUsePolicy({
      runnerId: world.macId,
      ownerUserId: world.owner.userId,
      appApproval: "ask",
      requestId: "policy-ask",
    });
    expect(await world.appAccess()).toEqual({ Notes: "read-write", Calendar: "blocked" });
    expect(
      macRow(json(await a.call("computer_apps", { query: "Computer use" }))).computers[0],
    ).toMatchObject({ computerId: world.macId });

    const runD = await world.startRun("More notes");
    // Several Macs and no runnerId: the refusal names each with its id.
    const studio = await world.addMac("Studio Mac");
    const d2 = await world.gateway(runD);
    expect(
      await d2.call("access_request", {
        ask: { kind: "app", app: "Notes", access: "read" },
        reason: "Read the notes.",
      }),
    ).toEqual(
      toolRefusal(
        "invalid_input",
        `This task is not running on a Mac set up for computer use, so name one with computerId. These are set up: ${mac} (${world.macId}), Studio Mac (${studio}).`,
      ),
    );

    // An offline Mac is named, and nothing is created.
    world.fakeMac.detach();
    const setupRequests = await world.persistence.listComputerAppSetupRequests(world.owner.userId);
    expect(
      await a.call("access_request", {
        ask: { kind: "app", computerId: world.macId, app: "Mail", access: "read" },
        reason: "Find the invoice.",
      }),
    ).toEqual(toolRefusal("conflict", `${mac} is offline.`));
    expect(await world.persistence.listComputerAppSetupRequests(world.owner.userId)).toEqual(
      setupRequests,
    );
    const offlineSearch = json(await a.call("computer_apps", { computerId: world.macId }));
    const offlineCatalog = json(await a.call("computer_apps", { query: "Computer use" }));
    expect(macRow(offlineCatalog).computers[0]).toMatchObject({
      blocked: { code: "computer_offline" },
    });
    expect(offlineSearch.computer.blocked).toEqual(macRow(offlineCatalog).computers[0]!.blocked);
    expect(offlineSearch).not.toHaveProperty("apps");
    expect(JSON.stringify(offlineCatalog)).not.toContain("toolRef");
    expect(
      await a.call("computer_use", { code: 'await (await app("Notes")).windows()' }),
    ).toMatchObject({
      isError: true,
      structuredContent: {
        error: { ...macRow(offlineCatalog).computers[0]!.blocked, performed: [] },
      },
    });

    // A Trigger occurrence acts as its anchor task (Brief T5): it is offered computer_use and
    // access_request, and follows the same computerId validation as a Run.
    await world.fakeMac.attach();
    const trigger = await world.gateway(runA, true);
    expect(
      await trigger.call("access_request", {
        ask: { kind: "app", app: "Notes", access: "read" },
        reason: "Look.",
      }),
    ).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "invalid_input" },
      },
    });
    expect(text(await trigger.call("computer_use", { code: "return 1" }))).toBe("1");
    await world.close();
  });
});
