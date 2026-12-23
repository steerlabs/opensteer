import {
  createTask,
  send,
  startRunner,
  type StartedRunner,
} from "./recording-runner.test-support.js";
import { RunnerAuthenticator } from "./runner-authenticator.js";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunId } from "@opensteer/core";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { expect, it, vi } from "vitest";
import {
  startMachineAccessWireHost,
  type MachineAccessWireHost,
} from "../runtime/machine-access-protocol.test-support.js";

/**
 * The main computer enrolled again with a new key, as a personal Linux computer is after its
 * Opensteer was restored: its folder keeps what its engines remember, and only its key is new. A
 * real Host on PostgreSQL and the production Runner runtime. Only the engine is a fake.
 */
it("carries on a task's own engine conversation after the main computer got a new key", async () => {
  const database = await cloneTestDatabase("host");
  const root = await realpath(await mkdtemp(join(tmpdir(), "new-permit-")));
  const data = join(root, "runner");
  const runners: StartedRunner[] = [];
  let host: MachineAccessWireHost | undefined;
  try {
    host = await startMachineAccessWireHost(database.url, { manualRunner: true });
    const { store, ownerId, hostingComputerId } = host;
    const environmentId = host.config.personal!.environmentId;
    const start = async (token: string) => {
      const runner = await startRunner(host!, {
        dataDirectory: data,
        environmentId,
        kind: "main",
        name: "Main computer",
        runnerId: hostingComputerId,
        storesOutliveKey: true,
        token,
      });
      runners.push(runner);
      return runner;
    };
    const completed = (runId: RunId) =>
      vi.waitFor(
        async () => {
          const run = await store.database
            .selectFrom("runs")
            .select("status")
            .where("id", "=", runId)
            .executeTakeFirstOrThrow();
          expect(run.status).toBe("completed");
        },
        { timeout: 20_000 },
      );
    const key = async () =>
      (await store.runnerForAuthentication(hostingComputerId))?.publicKeyFingerprint;

    const before = await start(host.hostingRunnerEnrollmentToken);
    const threadId = await createTask(host, environmentId, "Older task");
    await completed(await send(host, threadId, "First"));
    await completed(await send(host, threadId, "Second"));
    const [first, second] = before.conversations;
    expect(first).toEqual({ reference: expect.any(String), resumed: false });
    expect(second).toEqual({ reference: first!.reference, resumed: true });
    const oldKey = await key();
    await before.stop();

    // A new permit: of the Runner's folder only what its engines remember stays.
    for (const [directory, kept] of [
      [data, "private"],
      [join(data, "private"), "harness-state"],
    ] as const)
      for (const entry of await readdir(directory))
        if (entry !== kept) await rm(join(directory, entry), { force: true, recursive: true });
    const authenticator = new RunnerAuthenticator({
      issuancePrivateKey: generateKeyPairSync("ed25519").privateKey,
      store,
    });
    const permit = await authenticator.createConfirmedMainEnrollment({
      allowedModules: ["agents"],
      createdBy: ownerId,
      idempotencyKey: "new-permit",
      lifetimeSeconds: 300,
    });
    expect(permit.runnerId).toBe(hostingComputerId);
    const after = await start(permit.token);
    await vi.waitFor(async () => expect(await key()).not.toBe(oldKey), { timeout: 20_000 });
    const newTask = await createTask(host, environmentId, "Newer task");
    await completed(await send(host, newTask, "New"));
    await completed(await send(host, threadId, "Third"));
    expect(after.conversations).toEqual([
      { reference: expect.any(String), resumed: false },
      { reference: first!.reference, resumed: true },
    ]);
  } finally {
    for (const runner of runners.reverse()) await runner.stop();
    await host?.close().catch(() => undefined);
    await database.drop();
    await rm(root, { force: true, recursive: true });
  }
}, 90_000);
