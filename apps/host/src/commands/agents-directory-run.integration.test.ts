import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ThreadAccessMode, ThreadId } from "@opensteer/core";
import { AgentConnectionStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { expect, it } from "vitest";
import {
  connectionCredentialPrefix,
  credentialHash,
} from "../mcp/connections/connection-authenticator.js";
import { mcpResourcePath } from "../mcp/connections/connection-oauth.js";
import {
  connectCallerMachine,
  dispatchCallerRun,
  startPrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { testRpcData } from "../server/test-host-api-request.js";

/**
 * Review of the Agents directory rule (`connectionDirectoryScope`): the person's own Run read the
 * connected agents through `opensteer_state` in every mode before the rule. A Run is no
 * connection, so "sees only itself" leaves it nothing: in an ask mode it is now told, as a
 * completed read, that no agent is connected.
 */
it.for(["full-access", "auto", "approval-required"] as const)(
  "tells the person's own %s Run which agents are connected",
  { timeout: 120_000 },
  async (mode: ThreadAccessMode) => {
    const database = await cloneTestDatabase("host");
    const close: (() => Promise<unknown>)[] = [() => database.drop()];
    try {
      const host = await startPrivateMachineHost(database.url, { logger: false });
      close.unshift(() => host.close());
      const machine = await connectCallerMachine(host, {
        name: "Directory computer",
        token: host.hostingRunnerEnrollmentToken,
      });
      close.unshift(() => machine.close());
      const { thread } = (await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          environmentId: machine.environmentId,
          harnessInstanceId: machine.harnessInstanceId,
          idempotencyKey: randomUUID(),
          modelSelection: {
            modelId: "gpt-5.6-sol",
            options: { effort: "low" },
            providerId: "openai",
          },
          title: "Directory",
          accessMode: mode,
          type: "thread.create",
        } as never,
        { headers: host.ownerHeaders },
      )) as { thread: { id: ThreadId } };
      const run = await dispatchCallerRun(host, machine, {
        key: "directory",
        title: "Directory",
        threadId: thread.id,
      });
      const connections = new AgentConnectionStore(host.store.database);
      const agent = await connections.create({
        userId: host.ownerId,
        label: "A connected agent",
        clientName: "A connected agent",
        accessMode: "full-access",
        resource: new URL(mcpResourcePath, host.origin).href,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant: { scope: "everything" },
      });
      await connections.connect(agent.id, {
        accessHash: credentialHash(
          `${connectionCredentialPrefix}${randomBytes(32).toString("base64url")}`,
        ),
      });
      const client = new Client({ name: "agents-directory-run", version: "1" });
      close.unshift(() => client.close());
      await client.connect(
        new StreamableHTTPClientTransport(new URL(hostInternalRoutePaths.mcp, host.origin), {
          requestInit: { headers: { authorization: `Bearer ${run.toolsToken}` } },
        }) as unknown as Transport,
      );
      const answer = (await client.callTool({
        name: "opensteer_state",
        arguments: { area: "connections" },
      })) as {
        isError?: boolean;
        structuredContent?: { view?: { connections?: { id: string }[] } };
      };
      expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
      expect(answer.structuredContent?.view?.connections?.map(({ id }) => id)).toEqual([agent.id]);
    } finally {
      for (const step of close) await step().catch(() => undefined);
    }
  },
);
