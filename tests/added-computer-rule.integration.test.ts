import { randomUUID } from "node:crypto";
import { RequestIdSchema } from "../packages/core/src/index.js";
import { testRpcData } from "../apps/host/src/server/test-host-api-request.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chooseAccess } from "../apps/host/src/mcp/device-things.test-support.js";
import { localNamespace, localToolPath, slugify } from "../apps/host/src/plugins/provider-names.js";
import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  resetMachineAccessDatabase,
  startMachineAccessWireHost,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";
import { connectPluginMac } from "../apps/host/src/runtime/plugin-mac.test-support.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;

integration("a plugin an agent adds to another computer", () => {
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
  }, 120_000);
  afterAll(async () => database?.drop(), 120_000);
  beforeEach(async () => resetMachineAccessDatabase(database!.url));
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
  }, 60_000);
  const keep = <T extends { close(): Promise<void> }>(value: T): T => {
    closers.unshift(() => value.close());
    return value;
  };

  it("asks the person to install it, and gives the agent nothing they refused on the first", async () => {
    const registry = keep(await pluginFixtureRegistry(undefined, pluginFixtureFiles(1)));
    const host = keep(
      await startMachineAccessWireHost(database!.url, {
        remoteAccess: true,
        manualRunner: true,
        pluginCatalog: { url: `${registry.origin}/catalog` },
        pluginEngine: {
          npmRegistry: registry.origin,
          selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
        },
      }),
    );
    // The Home's own computer, without which no agent works here.
    keep(
      await connectCallerMachine(host, {
        name: "Caller",
        token: host.hostingRunnerEnrollmentToken,
      }),
    );
    const first = keep(await connectPluginMac(host, { name: "First Mac" }));
    const second = keep(await connectPluginMac(host, { name: "Second Mac" }));
    const { pluginId } = await first.install();
    const target = (deviceId: string) =>
      ({ kind: "plugin", pluginId, source: { kind: "device", deviceId } }) as never;
    await chooseAccess(host.store.database, host.ownerId, {
      ...(target(first.deviceId) as object),
      rule: "refuse",
    } as never);
    const agent = keep(await connectAgent(host, { scope: "everything" }));
    const onSecond = () =>
      host.store.database
        .selectFrom("pluginServers")
        .select(["installationId", "accessRule"])
        .where("pluginId", "=", pluginId)
        .where("computerId", "=", second.runnerId)
        .executeTakeFirst();
    const asked = await agent.call("opensteer_command", {
      command: {
        type: "plugins.server.install",
        pluginId,
        deviceId: second.deviceId,
        idempotencyKey: randomUUID(),
      },
    });
    expect(asked.structuredContent, JSON.stringify(asked.content)).toMatchObject({
      status: "pending",
    });
    expect(await onSecond()).toBeUndefined();
    // The person says yes to the install. That says nothing of what the agent may do with it.
    const requestId = RequestIdSchema.parse(asked.structuredContent!.requestId);
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.command.approve",
        requestId,
        idempotencyKey: randomUUID(),
        expectedRevision: (await host.store.requests.revision(requestId))!,
      },
      { headers: host.ownerHeaders },
    );
    const done = await agent.call("opensteer_request_read", { requestId, waitMs: 20_000 });
    expect(done.structuredContent, JSON.stringify(done.content)).toMatchObject({
      request: { status: "approved-done" },
    });

    const added = (await onSecond())!;
    expect(added.accessRule).toBe("refuse");
    const namespace = localNamespace(
      slugify("Calendar on Second Mac"),
      `app_server_${added.installationId}`,
    );
    const call = await agent.call("plugin_call", {
      calls: { path: localToolPath(namespace, "list_events"), input: {} },
    });
    expect(call).toMatchObject({
      isError: true,
      structuredContent: {
        error: { access: { because: "rule", target: target(second.deviceId) } },
      },
    });
    expect([...first.calls, ...second.calls]).toEqual([]);
  });
});
