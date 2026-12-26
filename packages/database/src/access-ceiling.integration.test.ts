import type { ThreadAccessMode } from "@opensteer/core";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { modeWithinCeiling } from "./access-ceiling.js";
import { putCompanyInForce } from "./company.test-support.js";
import { runToolRefreshScope } from "./execution-store.js";
import { admitExecution, liveAgentConnection } from "./resource-access.js";
import { describeStore } from "./store.integration.test-support.js";

describeStore("The most freedom a company gives an agent", (it) => {
  it("holds work under way at once, for the person's own and a connected agent's, and is lifted", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const f = await startRunFixture("ceiling");
    const connections = new AgentConnectionStore(database);
    const agent = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(agent.id, { accessHash: "ceiling-hash" });
    const modes = async () => {
      const run = await admitExecution(database, {
        ownerUserId: f.userId,
        subject: { kind: "binding", bindingId: `run:${f.run.id}` },
      });
      const connection = await liveAgentConnection(database, f.userId, agent.id, { acting: true });
      // The person acting themselves is not an agent.
      const person = await admitExecution(database, {
        ownerUserId: f.userId,
        subject: { kind: "person" },
        threadId: f.threadId,
      });
      return [run.mode, run.taskMode, connection.accessMode, person.mode, person.taskMode];
    };
    const all = (mode: ThreadAccessMode) => [mode, mode, mode, "full-access", mode];
    expect(await modes()).toEqual(all("full-access"));
    putCompanyInForce(database, { limits: { access: "auto" } });
    expect(await modes()).toEqual(all("auto"));
    expect(modeWithinCeiling(database, "approval-required")).toBe("approval-required");
    expect((await runToolRefreshScope(database, f.run.id))?.accessMode ?? "auto").toBe("auto");
    putCompanyInForce(database, { limits: { access: "approval-required" } });
    expect(await modes()).toEqual(all("approval-required"));
    putCompanyInForce(database, null);
    expect(await modes()).toEqual(all("full-access"));
  });

  it("starts the next Run within it, says so on the Run and keeps the person's choice", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture, startRunFixture, store } = storeFixture;
    putCompanyInForce(database, { limits: { access: "auto" } });
    const limited = await startRunFixture("ceiling-run");
    const stored = async (threadId: typeof limited.threadId) =>
      (await store.getThreadForOwner(threadId, limited.userId))?.accessMode;
    expect(limited.run.accessMode).toBe("auto");
    expect(await stored(limited.threadId)).toBe("full-access");
    putCompanyInForce(database, null);
    const free = await createRunFixture("ceiling-free");
    expect(await stored(free.threadId)).toBe("full-access");
    expect((await startRunFixture("ceiling-free-run")).run.accessMode).toBe("full-access");
  });
});
