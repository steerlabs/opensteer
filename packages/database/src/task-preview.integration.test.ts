import { createId } from "@opensteer/core";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { taskPreviewComputer } from "./resource-access.js";
import { describeStore } from "./store.integration.test-support.js";

describeStore("a task's private preview", (it) => {
  it("follows the owner's open task after the Run ends, with remote files closed", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const f = await storeFixture.startRunFixture("preview");
    const id = await store.requireSelfDeviceId(f.runnerId);
    const preview = () => taskPreviewComputer(database, f.userId, f.threadId);
    const agents = (on: boolean) =>
      database
        .updateTable("devices")
        .set({
          accessPolicy: sql`${JSON.stringify({ ...machineAccessPolicyDefault, reach: "nobody", commands: false, agents: on })}::jsonb`,
        })
        .where("id", "=", id)
        .execute();
    await agents(true);
    expect(await preview()).toBe(f.runnerId);
    expect(await taskPreviewComputer(database, createId("user"), f.threadId)).toBeNull();
    expect(await taskPreviewComputer(database, f.userId, createId("thread"))).toBeNull();
    await database
      .updateTable("runs")
      .set({ status: "completed", completedAt: new Date() })
      .where("id", "=", f.run.id)
      .execute();
    expect(await preview()).toBe(f.runnerId);
    await agents(false);
    expect(await preview()).toBeNull();
    await agents(true);
    await database
      .updateTable("threads")
      .set({ doneAt: new Date() })
      .where("id", "=", f.threadId)
      .execute();
    expect(await preview()).toBeNull();
  });

  it("requires the original delegation to still hold Tasks and the computer", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("delegated-preview");
    const agent = new AgentConnectionStore(database);
    const created = await agent.create({
      userId: f.userId,
      label: "Preview",
      clientName: "Preview",
      resource: "https://example.test/mcp",
      accessMode: "full-access",
      grant: { scope: "everything" },
      expiresAt: new Date(Date.now() + 60_000),
    });
    await agent.connect(created.id, { accessHash: crypto.randomUUID() });
    const preview = () => taskPreviewComputer(database, f.userId, f.threadId);
    await database
      .updateTable("threads")
      .set({ originConnectionId: created.id })
      .where("id", "=", f.threadId)
      .execute();
    expect(await preview()).toBeNull();
    await database
      .updateTable("runs")
      .set({ connectionId: created.id })
      .where("id", "=", f.run.id)
      .execute();
    expect(await preview()).toBe(f.runnerId);
    await database
      .updateTable("agentConnections")
      .set({ revokedAt: new Date() })
      .where("id", "=", created.id)
      .execute();
    expect(await preview()).toBeNull();
  });
});
