import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  createDatabase,
  migrateToLatest,
  OpensteerStore,
  PluginAgentStore,
  PluginServerStore,
  PluginStore,
  setPluginRule,
  withPersonalTransaction,
  type PluginServerDescriptor,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { ofNoCompany } from "@opensteer/database/test-support/company";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { pluginPartsTestMigrationProvider } from "@opensteer/database/test-support/migrations";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { pluginComputerStoppedMessage } from "./engine-protocol.js";
import { PluginAuthority } from "./plugin-authority.js";
import { PluginExecutions } from "./plugin-executions.js";
import type { PluginService } from "./plugin-service.js";

it("holds unattended server writes while the computer is stopped and resumes them afterwards", async (test) => {
  const clone = await cloneTestDatabase("host");
  const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  test.onTestFinished(async () => {
    try {
      await database.destroy();
    } finally {
      await clone.drop();
    }
  });
  await migrateToLatest(database, pluginPartsTestMigrationProvider());
  const home = await seedPersonalFixture(database, "/tmp/plugin-executions-stopped-fixture");
  const owner = home.userId;

  const plugins = new PluginStore(database);
  const serverStore = new PluginServerStore(database);
  const server: PluginServerDescriptor = {
    kind: "attach",
    launch: { type: "streamable-http", url: "http://127.0.0.1:4012/mcp", headers: {} },
  };
  const reserved = await plugins.reserve({
    ownerId: owner,
    callerKey: owner,
    publishKey: "first",
    name: "Server fixture",
  });
  if (reserved.kind !== "reserved") throw new Error("Expected a fresh plugin reservation.");
  const { pluginId, nextVersion } = reserved;
  const staged = await serverStore.stage({
    ownerId: owner,
    pluginId,
    computerId: home.runnerId,
    descriptor: server,
    version: nextVersion,
  });
  await commitPersonalMutation(database, (tx) =>
    plugins.commitVersion(tx, {
      ownerId: owner,
      callerKey: owner,
      publishKey: "first",
      name: "Server fixture",
      pluginId,
      nextVersion,
      pageSource: null,
      server,
      stagedServer: {
        computerId: staged.computerId,
        generation: staged.generation,
        tools: [],
      },
    }),
  );
  await setPluginRule(
    database,
    {
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "allow" },
    },
    { ownerUserId: owner },
  );

  let stopped = true;
  let onBeforeSend: (() => void) | undefined;
  const sent: string[] = [];
  const store = new OpensteerStore(database);
  const records = new PluginAgentStore(database);
  const authority = new PluginAuthority({
    store,
    settings: records,
    owner: async () => owner,
    computerStopped: () => stopped,
  });
  const localServerTool: NonNullable<PluginExecutions["options"]["localServerTool"]> = async (
    _owner,
    _installationId,
    _version,
    tool,
  ) => {
    if (tool !== "read" && tool !== "write") return undefined;
    return {
      readOnly: tool === "read",
      call: async (_args, recordOwnerHandoff, _signal, authorize) => {
        onBeforeSend?.();
        await withPersonalTransaction(database, async (tx) => {
          if (authorize) await authorize(tx);
          if (recordOwnerHandoff) await recordOwnerHandoff(tx);
        });
        sent.push(tool);
        return { content: [], structuredContent: { ok: true } };
      },
    };
  };
  const executions = new PluginExecutions({
    store,
    records,
    authority,
    service: {} as PluginService,
    localServerTool,
    onError: (error) => {
      throw error;
    },
  });
  const call = (
    tool: "read" | "write",
    idempotencyKey: string,
    invocation?: Parameters<PluginExecutions["callOwner"]>[4],
  ) =>
    executions.callOwner(
      owner,
      { pluginId, version: 1, tool, input: {}, idempotencyKey },
      undefined,
      undefined,
      invocation,
    );

  await expect(call("write", "unattended-write", {})).rejects.toMatchObject({
    code: "conflict",
    reason: "computer-stopped",
    message: pluginComputerStoppedMessage,
    retryable: true,
  });
  expect(sent).toEqual([]);

  // Read-only calls and calls made by the person remain available while stopped.
  expect(await call("read", "unattended-read", {})).toMatchObject({
    version: 1,
    result: { status: "completed", value: { ok: true } },
  });
  expect(await call("write", "person-direct")).toMatchObject({
    version: 1,
    result: { status: "completed", value: { ok: true } },
  });
  authority.pinOwnerCall("owner:person", owner, pluginId, "v1", undefined, {
    unattended: false,
    readOnly: false,
  });
  try {
    expect(await call("write", "person-nested", { executionId: "owner:person" })).toMatchObject({
      version: 1,
      result: { status: "completed", value: { ok: true } },
    });
  } finally {
    authority.endOwnerCall("owner:person");
  }
  expect(sent).toEqual(["read", "write", "write"]);

  stopped = false;
  expect(await call("write", "unattended-write", {})).toMatchObject({
    version: 1,
    result: { status: "completed", value: { ok: true } },
  });
  expect(sent).toEqual(["read", "write", "write", "write"]);

  // Stopping before handoff refuses the call before it is sent.
  onBeforeSend = () => {
    stopped = true;
  };
  await expect(call("write", "unattended-late-stop", {})).rejects.toMatchObject({
    code: "conflict",
    reason: "computer-stopped",
    message: pluginComputerStoppedMessage,
    retryable: true,
  });
  expect(sent).toEqual(["read", "write", "write", "write"]);
});
