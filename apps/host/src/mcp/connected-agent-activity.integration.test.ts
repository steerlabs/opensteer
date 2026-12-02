import { hostApiVersion } from "@opensteer/deployment-authority";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import { openRealtime } from "../runtime/machine-access-protocol.test-support.js";
import {
  startPrivateMachineHost,
  waitForCondition,
} from "../runtime/private-machine-host.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import { mcpResourcePath } from "./connections/connection-oauth.js";

// These need a PostgreSQL test database, which `pnpm test:integration` provides.
const integration = process.env.OPENSTEER_TEST_DATABASE_URL ? describe : describe.skip;

type Frame = Record<string, unknown> & {
  readonly type?: string;
  readonly connectionId?: string;
  readonly cleared?: boolean;
  readonly items?: readonly { readonly summary: string; readonly inFlight: boolean }[];
};

/**
 * What a connected agent does, as the Home's gateway witnessed it, reaches its owner's apps and
 * nothing else: no socket that asked for notifications only, and never the agent.
 */
integration("a connected agent's witnessed activity", () => {
  const close: (() => Promise<unknown>)[] = [];
  let host: Awaited<ReturnType<typeof startPrivateMachineHost>>;
  beforeAll(async () => {
    const database = await cloneTestDatabase("host");
    close.unshift(async () => database.drop?.());
    host = await startPrivateMachineHost(database.url, { logger: false });
    close.unshift(() => host.close());
  }, 120_000);
  afterAll(async () => {
    for (const step of close) await step().catch(() => undefined);
  }, 120_000);

  const activityOf = (messages: readonly Record<string, unknown>[], connectionId: string) =>
    (messages as Frame[]).filter(
      (message) =>
        message.type === "host.connected-agent-activity" && message.connectionId === connectionId,
    );

  it("goes to the owner's attached sockets only, again to one attaching later, and clears on Disconnect", async () => {
    const owner = await openRealtime(host, host.ownerHeaders, ["browser-profile"]);
    close.unshift(() => owner.close());
    const notificationsOnly = await openRealtime(host, host.ownerHeaders);
    close.unshift(() => notificationsOnly.close());
    notificationsOnly.socket.send(
      JSON.stringify({
        type: "client.attach",
        apiVersion: hostApiVersion,
        generation: 1,
        interests: [],
        installed: {},
        notificationsOnly: true,
      }),
    );
    const agent = await connectAgent(host, { scope: "everything" }, "full-access");
    close.unshift(() => agent.close());

    const read = await agent.call("opensteer_state", { area: "settings" });
    expect(read.isError, JSON.stringify(read)).not.toBe(true);
    // Returned: past tense, and nothing of it in flight.
    await waitForCondition(async () =>
      activityOf(owner.messages, agent.id).some(
        ({ items }) =>
          items?.some(({ summary, inFlight }) => summary === "Read settings" && !inFlight) === true,
      ),
    );
    expect(activityOf(notificationsOnly.messages, agent.id)).toEqual([]);
    expect(JSON.stringify(activityOf(owner.messages, agent.id))).not.toContain("view");

    // A socket attaching now is told what the agent did, with no opt-in.
    const later = await openRealtime(host, host.ownerHeaders, ["browser-profile"]);
    close.unshift(() => later.close());
    await waitForCondition(async () => activityOf(later.messages, agent.id).length > 0);
    expect(activityOf(later.messages, agent.id).at(-1)?.items).toMatchObject([
      { summary: "Read settings", inFlight: false },
    ]);

    // Disconnect: gone from every one of the owner's apps at once.
    await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "connection.revoke", connectionId: agent.id, idempotencyKey: "revoke-activity" },
      { headers: host.ownerHeaders },
    );
    await waitForCondition(async () =>
      activityOf(owner.messages, agent.id).some(({ cleared }) => cleared === true),
    );
    expect(activityOf(notificationsOnly.messages, agent.id)).toEqual([]);
  }, 60_000);

  it("replays a call retried on a session the Home never stored, never running it twice", async () => {
    const agent = await connectAgent(host, { scope: "everything" }, "full-access");
    close.unshift(() => agent.close());
    const url = new URL(mcpResourcePath, host.origin);
    const post = (body: unknown, sessionId?: string) =>
      fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...(sessionId
            ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-11-25" }
            : {}),
        },
        body: JSON.stringify(body),
      });
    const initialized = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "retrying agent", version: "1" },
      },
    });
    expect(initialized.status).toBe(200);
    const sessionId = initialized.headers.get("mcp-session-id")!;
    expect(sessionId).toBeTruthy();
    const commands = async () =>
      (
        await host.store.database
          .selectFrom("commands")
          .select(["id", "type"])
          .where("type", "=", "browser.profile.create")
          .execute()
      ).length;
    const before = await commands();
    const call = {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "opensteer_command",
        arguments: {
          command: { type: "browser.profile.create", input: { name: "Retried profile" } },
        },
      },
    };
    const first = await post(call, sessionId);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { result?: { structuredContent?: unknown } };
    // The same session id and request id, as a client retries after losing the answer.
    const again = await post(call, sessionId);
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as { result?: { structuredContent?: unknown } };
    expect(againBody.result?.structuredContent).toEqual(firstBody.result?.structuredContent);
    expect(await commands()).toBe(before + 1);
  }, 60_000);
});
