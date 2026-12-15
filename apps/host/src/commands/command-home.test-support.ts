import type { HostConfig } from "@opensteer/config";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { AgentGrant, ThreadAccessMode, ThreadId } from "@opensteer/core";
import { AgentConnectionStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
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
import type { HomeFilesTransport } from "../threads/rooted-file-reader.js";

export interface CommandHomeOptions {
  readonly engine?: Parameters<typeof connectCallerMachine>[1]["engine"];
  readonly webDistribution?: HostConfig["webDistribution"];
  readonly homeFilesTransport?: HomeFilesTransport;
}

export async function commandHome(
  close: (() => Promise<unknown>)[],
  { engine, webDistribution, homeFilesTransport }: CommandHomeOptions = {},
) {
  const database = await cloneTestDatabase("host");
  close.unshift(async () => database.drop?.());
  const host = await startPrivateMachineHost(database.url, {
    logger: false,
    ...(homeFilesTransport ? { homeFilesTransport } : {}),
    ...(webDistribution ? { webDistribution } : {}),
  });
  close.unshift(() => host.close());
  const machine = await connectCallerMachine(host, {
    name: "Commands computer",
    ...(engine ? { engine } : {}),
    token: host.hostingRunnerEnrollmentToken,
  });
  close.unshift(() => machine.close());
  const owner = host.ownerId;
  const task = async (title: string, accessMode: ThreadAccessMode) =>
    (
      (await testRpcData(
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
          title,
          accessMode,
          type: "thread.create",
        } as never,
        { headers: host.ownerHeaders },
      )) as { thread: { id: ThreadId } }
    ).thread.id;
  const clients: Client[] = [];
  const mcp = async (url: URL, bearer: string) => {
    const client = new Client({ name: "command-tools", version: "1" });
    clients.push(client);
    close.unshift(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${bearer}` } },
      }) as unknown as Transport,
    );
    return client;
  };
  const runIds: Record<string, string> = {};
  const runFor = async (mode: ThreadAccessMode, key: string) => {
    const run = await dispatchCallerRun(host, machine, {
      key,
      title: key,
      threadId: await task(key, mode),
    });
    runIds[key] = run.runId;
    return mcp(new URL(hostInternalRoutePaths.mcp, host.origin), run.toolsToken);
  };
  const connections = new AgentConnectionStore(host.store.database);
  const connect = async (grant: AgentGrant, label = "Commands agent") => {
    const record = await connections.create({
      userId: owner,
      label,
      clientName: label,
      accessMode: "full-access",
      resource: new URL(mcpResourcePath, host.origin).href,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant,
    });
    const token = `${connectionCredentialPrefix}${randomBytes(32).toString("base64url")}`;
    await connections.connect(record.id, { accessHash: credentialHash(token) });
    return {
      id: record.id,
      token,
      client: await mcp(new URL(mcpResourcePath, host.origin), token),
    };
  };
  const call = async (client: Client, name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content?: unknown;
    };
  const rename = (name: string) => ({
    command: {
      type: "harness.rename",
      environmentId: machine.environmentId,
      harnessInstanceId: machine.harnessInstanceId,
      name,
    },
  });

  return {
    host,
    machine,
    owner,
    clients,
    runFor,
    runIds,
    mcp,
    connections,
    connect,
    call,
    rename,
    task,
  };
}
