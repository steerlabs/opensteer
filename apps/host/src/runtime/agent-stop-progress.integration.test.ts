import { randomUUID } from "node:crypto";
import {
  AgentConnectionStore,
  beginCommandAttempt,
  settleCommandAttempt,
} from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { RealtimeHub } from "@opensteer/orchestration";
import { expect, it, vi } from "vitest";
import { testRpcData } from "../server/test-host-api-request.js";
import { startPrivateMachineHost } from "./private-machine-host.test-support.js";
import { createHostRuntime } from "./runtime.js";

it("publishes Stop and one completion to the owner, including across restart", async () => {
  const clone = await cloneTestDatabase("host");
  const host = await startPrivateMachineHost(clone.url, { logger: false });
  const notices = vi.spyOn(RealtimeHub.prototype, "publishConnectionsChanged");
  try {
    const { database } = host.store;
    const connections = new AgentConnectionStore(database);
    const userId = host.ownerId;
    const { id: connectionId } = await connections.create({
      userId,
      label: "Helper",
      clientName: "Helper",
      accessMode: "full-access",
      grant: { scope: "everything" },
      resource: new URL("/mcp", host.origin).href,
    });
    await connections.connect(connectionId, { accessHash: randomUUID() });
    const begin = async () => {
      const attempt = await beginCommandAttempt(database, {
        requestedBy: userId,
        connectionId,
        callerKey: `connection:${connectionId}`,
        type: "machine.revoke",
        idempotencyKey: randomUUID(),
      });
      if (attempt.kind !== "begun") throw new Error("Expected a new command");
      return attempt.id;
    };
    const control = (type: "agent.stop" | "agent.resume") =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type,
          connectionId,
          idempotencyKey: randomUUID(),
        },
        { headers: host.ownerHeaders },
      );
    const read = async () => {
      const result = await testRpcData(
        host.origin,
        "connections.list",
        {},
        { headers: host.ownerHeaders },
      );
      return result.connections.find((row) => row.id === connectionId);
    };
    const commands = await Promise.all([begin(), begin()]);
    notices.mockClear();
    await control("agent.stop");
    expect(notices).toHaveBeenCalledExactlyOnceWith(userId);
    expect(await read()).toMatchObject({ stopPending: true, state: "active" });
    await Promise.all(commands.map((id) => settleCommandAttempt(database, id, "done")));
    await vi.waitFor(() => expect(notices).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(notices).toHaveBeenLastCalledWith(userId);
    expect(await read()).toMatchObject({ stopPending: false });
    await control("agent.resume");
    expect(notices).toHaveBeenCalledTimes(3);
    await begin();
    await control("agent.stop");
    expect(await read()).toMatchObject({ stopPending: true });
    await host.runtime.close();
    notices.mockClear();
    const restarted = await createHostRuntime(host.config, { logger: false });
    try {
      if (restarted.kind !== "personal") throw new Error("Expected a personal Home");
      await vi.waitFor(() => expect(notices).toHaveBeenCalledExactlyOnceWith(userId), {
        timeout: 10_000,
      });
      const store = new AgentConnectionStore(restarted.store.database);
      expect(await store.list(userId)).toMatchObject([{ id: connectionId, stopPending: false }]);
    } finally {
      await restarted.close();
    }
  } finally {
    notices.mockRestore();
    await host.close();
    await clone.drop?.();
  }
}, 60_000);
