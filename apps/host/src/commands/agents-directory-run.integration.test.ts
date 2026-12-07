import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ThreadAccessMode, ThreadId } from "@opensteer/core";
import { TriggerStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import type { HostToRunnerMessage } from "@opensteer/protocol";
import { expect, it, type TestContext } from "vitest";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import {
  connectCallerMachine,
  dispatchCallerRun,
  startPrivateMachineHost,
  waitForMessage,
} from "../runtime/private-machine-host.test-support.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { testRpcData } from "../server/test-host-api-request.js";

async function directoryHome(test: TestContext) {
  const database = await cloneTestDatabase("host");
  const close: (() => Promise<unknown>)[] = [() => database.drop()];
  test.onTestFinished(async () => {
    for (const step of close) await step().catch(() => undefined);
  });
  const host = await startPrivateMachineHost(database.url, { logger: false });
  close.unshift(() => host.close());
  const agent = await connectAgent(host, { scope: "everything" });
  close.unshift(() => agent.close());
  return { host, agent, close };
}

async function directoryTask(test: TestContext, mode: ThreadAccessMode) {
  const { host, agent, close } = await directoryHome(test);
  const machine = await connectCallerMachine(host, {
    name: "Directory computer",
    token: host.hostingRunnerEnrollmentToken,
    automations: true,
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
  const readAs = async (token: string) => {
    const client = new Client({ name: "agents-directory-run", version: "1" });
    close.unshift(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(hostInternalRoutePaths.mcp, host.origin), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }) as unknown as Transport,
    );
    const answer = await client.callTool({
      name: "opensteer_state",
      arguments: { area: "connections" },
    });
    return directoryIds(answer);
  };
  return { host, machine, thread, agent, readAs };
}

function directoryIds(answer: Record<string, unknown>) {
  expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
  return (
    answer.structuredContent as { view?: { connections?: { id: string }[] } } | undefined
  )?.view?.connections?.map(({ id }) => id);
}

it.for(["full-access", "auto", "approval-required"] as const)(
  "tells the person's own %s Run which agents are connected",
  { timeout: 120_000 },
  async (mode, test) => {
    const { host, machine, thread, agent, readAs } = await directoryTask(test, mode);
    const run = await dispatchCallerRun(host, machine, {
      key: "directory",
      title: "Directory",
      threadId: thread.id,
    });
    expect(await readAs(run.toolsToken)).toEqual([agent.id]);
  },
);

it("lets the person's automation program read the Agents directory", async (test) => {
  const { host, machine, thread, agent, readAs } = await directoryTask(test, "auto");
  const { trigger } = await new TriggerStore(host.store.database).create({
    actorThreadId: null,
    anchorThreadId: thread.id,
    createdBy: host.ownerId,
    idempotencyKey: randomUUID(),
    name: "Directory automation",
    source: {
      kind: "schedule",
      schedule: { kind: "cron", expression: "0 0 * * *", timezone: "UTC" },
    },
    script: { interpreter: null, text: "console.log('ok');" },
  });
  const dispatched = waitForMessage(machine.primary.socket, (incoming) => {
    const message = incoming as HostToRunnerMessage;
    return (
      message.type === "host.command" &&
      message.command.type === "trigger.execute" &&
      message.command.context.triggerId === trigger.id
    );
  });
  const started = await host.api["commands.dispatch"]({
    type: "trigger.run",
    triggerId: trigger.id,
    idempotencyKey: randomUUID(),
  });
  expect(started.ok, JSON.stringify(started)).toBe(true);
  const message = (await dispatched) as HostToRunnerMessage;
  if (message.type !== "host.command" || message.command.type !== "trigger.execute")
    throw new Error("The Runner did not receive the automation.");
  expect(await readAs(message.command.context.mcp.token)).toEqual([agent.id]);
});

it("lets a whole-Home Supervised connection read the directory while Selected reads only itself", async (test) => {
  const { host, agent, close } = await directoryHome(test);
  const selected = await connectAgent(host, { scope: "selected", tasks: true, resources: [] });
  close.unshift(() => selected.close());
  const supervised = await connectAgent(host, { scope: "everything" }, "approval-required");
  close.unshift(() => supervised.close());
  expect(directoryIds(await selected.call("opensteer_state", { area: "connections" }))).toEqual([
    selected.id,
  ]);
  expect(
    directoryIds(await supervised.call("opensteer_state", { area: "connections" }))?.sort(),
  ).toEqual([agent.id, selected.id, supervised.id].sort());
  expect(
    await host.store.database
      .selectFrom("requests")
      .select("id")
      .where("status", "=", "pending")
      .execute(),
  ).toEqual([]);
});
