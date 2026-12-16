import { createDatabase } from "@opensteer/database";
import { computerAppIdentityKey } from "@opensteer/integration-core/computer-app";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMachineAccessDatabase } from "../runtime/private-machine-host.test-support.js";
import {
  createWorld,
  desktopApps,
  json,
  text,
  windowIds,
} from "./computer-use-journey.test-support.js";
import { mcp } from "./computer-use-mcp.test-support.js";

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
 * Computer use on a Windows and a Linux computer, end to end: an app approved from the picker
 * and one an agent asked for, each persisted, found again by the connection lookup, and then
 * listed, bound, observed and operated by a task through the real gateway, platform and session
 * services over a real fenced `integrations` stream and real Postgres stores.
 */
integration.sequential("Computer use on Windows and Linux, end to end", () => {
  let isolated: Awaited<ReturnType<typeof createMachineAccessDatabase>>;
  let database: ReturnType<typeof createDatabase>;
  beforeAll(async () => {
    isolated = await createMachineAccessDatabase(baseDatabaseUrl!);
    database = createDatabase({
      applicationName: "host-computer-use-portable-journey-test",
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

  for (const desktopPlatform of ["win32", "linux"] as const) {
    const [picked, asked] = desktopApps[desktopPlatform];

    it(`${desktopPlatform}: approves from the picker and from an agent, then lists, binds, observes and acts`, async () => {
      const world = await createWorld(database, { desktopPlatform });
      try {
        const approvals = world.platform.devices.computerAppApprovals;

        // The picker: the person chooses an app the computer's driver listed, which arrives
        // split on the wire (`app: null` beside `desktopApp`) and is stored as itself.
        const request = await approvals.requestComputerAppSetup({
          kind: "app",
          definitionId: "macos-app",
          app: null,
          desktopApp: picked,
          access: "read-write",
          actorUserId: world.owner.userId,
          runnerId: world.macId,
        });
        await vi.waitFor(() => expect(world.fakeMac.waiting()).toContain(request.id));
        expect(world.fakeMac.lists.at(-1)?.approvals[0]?.request).toMatchObject({
          app: null,
          desktopApp: picked,
        });
        await world.approveOnMac(request);

        // Persisted, and found again by the connection lookup under its own identity.
        const stored = (await world.connections.listConnections(world.owner.userId)).find(
          ({ definitionId, status }) => definitionId === "macos-app" && status === "connected",
        );
        expect(stored?.computer).toMatchObject({
          access: "read-write",
          app: null,
          desktopApp: picked,
        });

        // The same approval covers this task immediately.
        const run = await world.startRun(`Use apps on ${desktopPlatform}`);
        const gateway = await world.gateway(run);
        const reviews = world.fakeMac.reviews.length;
        const use = json(
          await gateway.call("access_request", {
            ask: {
              kind: "app",
              computerId: world.macId,
              app: picked.displayName,
              access: "read-write",
            },
            reason: "Work in the approved app",
          }),
        ) as { kind: string; requestId: string; status: string };
        expect(use).toMatchObject({
          kind: "computer.app.access",
          status: "fulfilled",
          requestId: null,
        });
        expect(world.fakeMac.reviews).toHaveLength(reviews);

        // An agent asks for a second app by name; the computer resolves it, the person allows it.
        const ask = await gateway.call("access_request", {
          ask: {
            kind: "app",
            computerId: world.macId,
            app: asked.displayName,
            access: "read-write",
          },
          reason: "Work in both apps",
        });
        expect(ask.isError, JSON.stringify(ask)).toBeUndefined();
        const setup = (
          await world.persistence.listComputerAppSetupRequests(world.owner.userId)
        ).find((pending) => pending.desktopApp?.displayName === asked.displayName);
        if (!setup) throw new Error("The agent's ask left no approval");
        expect(setup).toMatchObject({ app: null, desktopApp: asked });
        await world.approveOnMac(setup);
        const connected = (await world.connections.listConnections(world.owner.userId))
          .filter(({ status }) => status === "connected")
          .map(({ computer }) => computer?.desktopApp);
        expect(connected).toEqual(expect.arrayContaining([picked, asked]));

        // The task lists the first app's windows, binds one, observes it and acts in it, then
        // moves to the second app in the same task: its pointer and keyboard follow it there.
        const result = await gateway.call("computer_use", {
          code: `const a=await app(${JSON.stringify(picked.displayName)}); print(await a.windows()); const w=await a.window("${windowIds[1]}"); await w.observe(); await w.click(1); const b=await app(${JSON.stringify(asked.displayName)}); const v=(await b.windows())[0]; const bw=await b.window(v.windowId); await bw.observe(); await bw.click(1); print(JSON.stringify({ bound: w.windowId, tab: w.tabId ?? null })); return "finished"`,
        });
        expect(result.isError, JSON.stringify(result)).toBeUndefined();
        expect(text(result)).toContain("finished");
        // A Windows or Linux window is bound without a native window tab: those name Mac windows.
        expect(text(result)).toContain(JSON.stringify({ bound: windowIds[1], tab: null }));
        const frames = world.fakeMac.frames.filter((frame) =>
          ["windows", "bind", "observe", "act"].includes(frame.operation),
        );
        expect(frames.map((frame) => frame.operation)).toEqual([
          "windows",
          "bind",
          "observe",
          "act",
          "windows",
          "bind",
          "observe",
          "act",
        ]);
        // Every frame names the app by its own Windows or Linux identity, never as a Mac app.
        expect(frames.slice(0, 4).map((frame) => frame.app)).toEqual(Array(4).fill(picked));
        expect(frames.slice(4).map((frame) => frame.app)).toEqual(Array(4).fill(asked));
        expect(frames[1]?.params).toEqual({ windowId: windowIds[1] });

        // The live summary carries both in `desktopApps`, never in the Mac-only `apps`.
        const [session] = world.computerUse.sessionsForRunner(world.macId);
        expect(session?.apps).toEqual([]);
        expect(session?.desktopApps).toEqual(expect.arrayContaining([picked, asked]));
        // One task holds the computer's one pointer and keyboard, now for the second app.
        expect(world.computerUse.inputSeat(world.macId)).toMatchObject({
          state: "held",
          holder: { runId: run.runId },
          consent: { scope: "app", appKey: computerAppIdentityKey(asked) },
        });

        // A second task cannot operate there while the first holds the pointer and keyboard:
        // nothing it asks for is performed.
        const actsBefore = world.fakeMac.frames.filter(({ operation }) => operation === "act");
        const other = await world.startRun("Another task");
        const otherGateway = await world.gateway(other);
        const refused = await otherGateway.call("computer_use", {
          code: `const a=await app(${JSON.stringify(asked.displayName)}); const v=(await a.windows())[0]; const w=await a.window(v.windowId); await w.observe(); await w.click(1)`,
        });
        expect(refused.isError).toBe(true);
        expect(world.fakeMac.frames.filter(({ operation }) => operation === "act")).toEqual(
          actsBefore,
        );

        // Review follows the first app's actual identity. The same code cannot spend it on the
        // other approved app, even when the same task has already operated both of them.
        await database
          .updateTable("threads")
          .set({ accessMode: "approval-required" })
          .where("id", "=", run.threadId)
          .execute();
        const code = `for(const name of ${JSON.stringify([picked.displayName, asked.displayName])}) {
          const a=await app(name);
          const w=await a.window((await a.windows())[0].windowId);
          await w.observe();
          await w.click(1);
        }`;
        const pending = await gateway.call("computer_use", { code });
        expect(pending, JSON.stringify(pending)).toMatchObject({ status: "pending" });
        expect(world.fakeMac.frames.filter(({ operation }) => operation === "act")).toEqual(
          actsBefore,
        );
        const { id: requestId } = await database
          .selectFrom("requests")
          .select("id")
          .where("originatingRunId", "=", run.runId)
          .where("status", "=", "pending")
          .where("kind", "=", "person.question")
          .executeTakeFirstOrThrow();
        await world.store.requests.answerPersonQuestion({
          requestId,
          expectedRevision: (await world.store.requests.revision(requestId))!,
          resolvedBy: world.owner.userId,
          response: { kind: "form", answers: { decision: ["allow"] } },
        });
        const stopped = await gateway.call("computer_use", { code, operationKey: requestId });
        expect(stopped, JSON.stringify(stopped)).toMatchObject({ isError: true });
        expect(JSON.stringify(stopped)).toContain("changed");
        expect(
          world.fakeMac.frames
            .filter(({ operation }) => operation === "act")
            .slice(actsBefore.length)
            .map((frame) => frame.app),
        ).toEqual([picked]);
      } finally {
        await world.close();
      }
    });
  }
});
