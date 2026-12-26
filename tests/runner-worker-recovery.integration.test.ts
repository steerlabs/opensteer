import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "../packages/core/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { expect, it, vi } from "vitest";
import { startPersonalRuntime } from "../apps/host/src/runtime/personal-startup.test-support.js";
import { WorkerPlacement } from "../apps/runner/src/workers/worker-placement.js";
import { PccClient } from "../apps/runner/src/workers/pcc-client.js";

it
  .skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL || process.platform === "win32")
  .each([true, false])(
  "starts queued input after a worker stop across a Home attach (socket available at restart: %s)",
  async (online) => {
    const database = await cloneTestDatabase("host");
    const root = await mkdtemp(join(tmpdir(), "stop-"));
    const socket = join(root, "api.sock");
    const records = join(root, "records");
    let boot = 0;
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === "/v1/list") res.end('{"workers":[]}');
      else if (boot === 1) res.writeHead(503).end('{"error":{"reason":"unavailable"}}');
      else if (online) res.end('{"state":"released","accessClosed":true}');
      else res.writeHead(403).end('{"error":{"reason":"denied","accessClosed":true}}');
    });
    async function listen() {
      server.listen(socket);
      await once(server, "listening");
    }
    const computerId = createId("runner");
    const placement = vi.spyOn(WorkerPlacement, "onComputer").mockImplementation(() => {
      boot++;
      const client = new PccClient(computerId, socket);
      vi.spyOn(client, "status").mockResolvedValue({
        layout: { readWrite: ["/"], readOnly: [], private: [] },
        now: new Date().toISOString(),
        expiresAt: null,
        ready: 1,
        available: true,
        active: 0,
        limit: 1,
        worker: { memoryMiB: 4096 },
        limits: { defaultLeaseSeconds: 300, maxWaitSeconds: 15, maxAgeSeconds: 7200 },
      });
      vi.spyOn(client, "create").mockImplementation(async (id) => ({
        id,
        state: "running",
        version: "v1",
        leaseUntil: new Date(Date.now() + 300000).toISOString(),
        maxUntil: new Date(Date.now() + 7200000).toISOString(),
        ssh: {
          address: "127.0.0.1",
          identityFile: "/key",
          port: 22,
          user: "owner",
          hostKey: "ssh-ed25519 AAAA",
        },
      }));
      const pool = new WorkerPlacement(
        client,
        () => 0,
        async () => ({
          idle: async () => true,
          memoryBytes: async () => 4096 * 1024 ** 2,
          start: ({ contain }) => ({
            ready: Promise.resolve(),
            wrap: contain,
            close: async () => ({ empty: false, oom: false }),
          }),
          close: async () => {},
        }),
        records,
      );
      pool.memory.reserveLocal(createId("run"), "other");
      // Run the fixture app-server under normal local supervision in place of SSH.
      const place = pool.place.bind(pool);
      vi.spyOn(pool, "place").mockImplementation(async (input) => {
        if (boot > 1) return undefined;
        return place({
          ...input,
          adapter: {
            workerLaunch: async () => ({
              executable: process.execPath,
              credentials: {},
              store: root,
              homeVariable: "CODEX_HOME",
              links: [],
            }),
          },
        });
      });
      return pool;
    });
    let stack: Awaited<ReturnType<typeof startPersonalRuntime>> | undefined;
    try {
      await listen();
      const { runtime } = await ownTestDatabaseProducer(database.url, async () => {
        const runtime = await startPersonalRuntime({
          databaseUrl: database.url,
          engineArguments: ["--scenario=reasoning", "--unique-threads", "--unique-turns"],
          agentHome: { computerId, path: join(root, "home") },
        });
        return { runtime, close: () => runtime.close() };
      });
      stack = runtime;
      const model = runtime.initialCatalog.models[0]!;
      const createThread = async () => {
        const created = await runtime.host.store.createThread({
          createdBy: (await runtime.host.store.firstUser())!.id,
          idempotencyKey: crypto.randomUUID(),
          environmentId: runtime.environmentId,
          harnessInstanceId: runtime.harnessInstanceId,
          modelSelection: { providerId: model.providerId, modelId: model.modelId, options: {} },
          title: "Worker restart",
        });
        return created.thread.id;
      };
      const threadId = await createThread();
      const send = async (target = threadId) => {
        const sent = await runtime.api["commands.dispatch"]({
          type: "thread.sendMessage",
          threadId: target,
          idempotencyKey: crypto.randomUUID(),
          delivery: "queue",
          content: [{ type: "text", text: "Say Done." }],
        });
        if (!sent.ok || sent.data.type !== "thread.sendMessage") throw new Error("Input rejected");
        return sent.data.message.id;
      };
      // Another worker closed before restart, but the Home missed its receipt.
      // Only the still-unproven worker will have a marker at the next boot.
      const other = await createThread();
      const prior = await runtime.waitForInput(await send(other), AbortSignal.timeout(30000));
      expect(prior.status).toBe("failed");
      const [closed] = await readdir(records);
      expect(closed).toContain(prior.runId);
      await rm(join(records, closed!));
      const first = await runtime.waitForInput(await send(), AbortSignal.timeout(30000));
      expect(first.status).toBe("failed");
      expect(await readdir(records)).toHaveLength(1);
      if (!online) await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.restartRunner();
      const followup = await send();
      const otherFollowup = await send(other);
      const thread = (target = threadId) =>
        runtime.host.store.database
          .selectFrom("threads")
          .select(["unconfirmedStopRunId", "runStartHoldReason"])
          .where("id", "=", target)
          .executeTakeFirstOrThrow();
      if (!online) {
        await vi.waitFor(
          async () => expect(await thread()).toMatchObject({ unconfirmedStopRunId: first.runId }),
          { timeout: 5000 },
        );
        // The Runner looks for the missing agent every two seconds, and finding none proves nothing.
        await expect(
          vi.waitFor(
            async () => expect((await thread()).unconfirmedStopRunId).not.toBe(first.runId),
            { timeout: 3000 },
          ),
          "the worker's stop was confirmed without proof",
        ).rejects.toThrow();
        expect(await thread()).toMatchObject({ unconfirmedStopRunId: first.runId });
        expect(await thread(other)).toMatchObject({ unconfirmedStopRunId: prior.runId });
        expect(runtime.runner!.activeRunIds()).toEqual([]);
        await listen();
      }
      const continued = await runtime.waitForInput(followup, AbortSignal.timeout(30000));
      expect(continued.status).toBe("completed");
      expect(await thread()).toEqual({ unconfirmedStopRunId: null, runStartHoldReason: null });
      const resumed = await runtime.waitForInput(otherFollowup, AbortSignal.timeout(30000));
      expect(resumed.status).toBe("completed");
      expect(await thread(other)).toEqual({ unconfirmedStopRunId: null, runStartHoldReason: null });
      expect(await readdir(records)).toEqual([]);
    } finally {
      await stack?.close();
      placement.mockRestore();
      server.close();
      await database.drop();
      await rm(root, { recursive: true, force: true });
    }
  },
  90000,
);
