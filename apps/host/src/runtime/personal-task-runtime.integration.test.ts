import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryPassService } from "../agents/memory-pass-service.js";
import { expect, it } from "vitest";
import { createId } from "@opensteer/core";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { startPersonalRuntime } from "./personal-startup.test-support.js";

it("executes a private task through the real Host and Runner with a fake Codex engine", async () => {
  const database = await cloneTestDatabase("host");
  const home = await mkdtemp(join(tmpdir(), "personal-fake-engine-home-"));
  let runtime: Awaited<ReturnType<typeof startPersonalRuntime>> | undefined;
  try {
    const owned = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await startPersonalRuntime({
        databaseUrl: database.url,
        engineArguments: ["--scenario=reasoning"],
        agentHome: { computerId: createId("runner"), path: home },
      });
      return { runtime, close: () => runtime.close() };
    });
    runtime = owned.runtime;
    const catalog = await runtime.host.store.getHarnessCatalog(
      runtime.environmentId,
      runtime.harnessInstanceId,
    );
    const model = catalog?.models[0];
    if (!model)
      throw new Error(
        `Fake engine published no model: ${catalog?.status} ${catalog?.detail ?? ""}`,
      );
    const created = await runtime.api["commands.dispatch"]({
      type: "thread.create",
      idempotencyKey: crypto.randomUUID(),
      environmentId: runtime.environmentId,
      harnessInstanceId: runtime.harnessInstanceId,
      modelSelection: { providerId: model.providerId, modelId: model.modelId, options: {} },
      title: "Personal cold start proof",
    });
    if (!created.ok) throw new Error(`Task admission failed: ${created.error.message}`);
    if (created.data.type !== "thread.create") throw new Error("Wrong task command receipt");
    const threadId = created.data.thread.id;
    const sendKey = crypto.randomUUID();
    const send = () =>
      owned.runtime.api["commands.dispatch"]({
        type: "thread.sendMessage",
        threadId,
        idempotencyKey: sendKey,
        delivery: "queue",
        content: [{ type: "text", text: "Say Done." }],
      });
    const sent = await send();
    if (!sent.ok || sent.data.type !== "thread.sendMessage")
      throw new Error("Task input was not admitted");
    const turn = await runtime.waitForInput(sent.data.message.id, AbortSignal.timeout(15000));
    expect(turn.status).toBe("completed");
    expect(turn.assistantText).toContain("Done.");
    const memory = new MemoryPassService({
      store: runtime.host.store,
      runners: {
        isAvailable: () => false,
        canRunHarness: () => false,
        harnessAccessModes: () => undefined,
      },
      readAgentInstructions: async () => null,
      onChanged: () => {},
      onError: (error) => {
        throw error;
      },
    });
    await memory.ensureForPersonal();
    expect(
      (
        await runtime.host.store.database
          .selectFrom("triggers")
          .select("systemRole")
          .where("systemRole", "is not", null)
          .execute()
      )
        .map((row) => row.systemRole)
        .sort(),
    ).toEqual(["memory-light", "memory-nightly"]);
    const previousHost = runtime.host;
    await runtime.restartHost();
    expect(runtime.host).not.toBe(previousHost);
    // Simulate the sender losing its acknowledgement and retrying after the Home restarts.
    // The previous boot's receipt must survive, even after the input ran to completion.
    expect(await send()).toMatchObject({
      ok: true,
      data: { type: "thread.sendMessage", message: { id: sent.data.message.id } },
    });
    const followup = await runtime.api["commands.dispatch"]({
      type: "thread.sendMessage",
      threadId,
      idempotencyKey: crypto.randomUUID(),
      delivery: "queue",
      content: [{ type: "text", text: "Say Done again." }],
    });
    if (!followup.ok || followup.data.type !== "thread.sendMessage")
      throw new Error("Restarted Personal Host did not admit its task continuation");
    const continued = await runtime.waitForInput(
      followup.data.message.id,
      AbortSignal.timeout(15000),
    );
    expect(continued.status).toBe("completed");
  } finally {
    await runtime?.close();
    await database.drop();
    await rm(home, { recursive: true, force: true });
  }
});
