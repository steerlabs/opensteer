import { createHostRuntime } from "../runtime/runtime.js";
import { ownTestDatabaseProducer } from "@opensteer/database/test-support/database";
import { mkdir, mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type HostApiCommand, runnerIntegrationsProtocolVersion } from "@opensteer/protocol";
import { LocalMcpServers } from "@opensteer/runner";
import { IntegrationPlatformStore } from "@opensteer/database";
import { testRpcData } from "../server/test-host-api-request.js";
import { connectComputerAppMachine } from "../computer-apps/computer-apps.test-support.js";
import {
  createMachineAccessDatabase,
  startPrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";

let database: Awaited<ReturnType<typeof createMachineAccessDatabase>>;
beforeAll(async () => {
  database = await createMachineAccessDatabase(process.env.OPENSTEER_TEST_DATABASE_URL!);
}, 120_000);
afterAll(async () => {
  await database?.drop();
}, 120_000);

it("queues plugin cleanup atomically, gates old Runners, acknowledges and replays on attach", async () => {
  const work = await realpath(await mkdtemp(join(tmpdir(), "plugin-data-removal-")));
  const host = await startPrivateMachineHost(database.url, { remoteAccess: true });
  const closers: (() => Promise<void>)[] = [];
  try {
    const local = new LocalMcpServers({ stateDirectory: work });
    const remove = vi.spyOn(local, "removePluginData").mockImplementationOnce(async () => {});
    const capable = await connectComputerAppMachine(host, [], {
      desktop: { localMcp: local },
      integrations: {
        platform: "darwin",
        protocolVersion: runnerIntegrationsProtocolVersion,
        pluginDataRemoval: 1,
      },
    });
    closers.push(() => capable.close());
    const oldLocal = new LocalMcpServers({ stateDirectory: work });
    const oldRemove = vi.spyOn(oldLocal, "removePluginData");
    const old = await connectComputerAppMachine(host, [], { desktop: { localMcp: oldLocal } });
    closers.push(() => old.close());
    const plugin = join(work, "plugin");
    await mkdir(plugin);

    const dispatch = (input: Extract<HostApiCommand, { type: "plugin.remove" }>) =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        {
          ...input,
          idempotencyKey: globalThis.crypto.randomUUID(),
        },
        { headers: host.ownerHeaders },
      );
    await host.runtime.localServers.installPackage({
      actorUserId: host.ownerId,
      directory: plugin,
      registration: {
        name: "removal-fixture",
        launch: { command: "node", args: ["-e", "process.stdin.resume()"] },
      },
      requestId: globalThis.crypto.randomUUID(),
      runnerId: capable.runnerId,
    });
    const connection = host.store.database;
    const installed = (await host.runtime.localServers.options.store.plugins.list()).find(
      ({ name }) => name === "removal-fixture",
    )!;
    const server = (await host.runtime.localServers.options.store.localMcp.list()).find(
      (row) => row.runnerId === capable.runnerId,
    );
    if (!server) throw new Error("Plugin server was not installed on the capable Runner");
    // A second server on an older computer must leave a durable cleanup obligation.
    const backing = await connection
      .selectFrom("pluginRegistryPlugins")
      .selectAll()
      .where("name", "=", "removal-fixture")
      .executeTakeFirstOrThrow();
    const active = await connection
      .selectFrom("pluginRegistryVersions")
      .selectAll()
      .where("pluginId", "=", backing.id)
      .where("version", "=", backing.activeVersion!)
      .executeTakeFirstOrThrow();
    if (!active.server || active.server.kind === "http")
      throw new Error("Expected a Runner server");
    const serverPart = active.server;
    const sibling = `app_${globalThis.crypto.randomUUID()}`;
    await connection.transaction().execute(async (tx) => {
      await tx
        .insertInto("pluginRegistryPlugins")
        .values({ ...backing, id: sibling, name: "old-device", namespace: null, creationKey: null })
        .execute();
      await tx
        .insertInto("pluginRegistryVersions")
        .values({
          ...active,
          pluginId: sibling,
          server: {
            ...serverPart,
            computerId: old.runnerId,
            backendServerId: `isv_${globalThis.crypto.randomUUID()}` as typeof server.id,
            serverName: "old-device",
          },
        })
        .execute();
      await tx
        .insertInto("pluginServers")
        .values({
          pluginId: sibling,
          version: active.version,
          computerId: old.runnerId,
          desiredState: "stopped",
          port: null,
          lastError: null,
        })
        .execute();
    });
    const data = join(work, "plugin-data", installed.id);
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "pairing"), "secret");
    const hostData = join(host.config.dataDirectory, "plugins", "data", installed.id);
    await mkdir(hostData, { recursive: true });
    await writeFile(join(hostData, "pairing"), "host-secret");
    await host.runtime.localServers.uninstall({
      actorUserId: host.ownerId,
      installationId: server.installationId,
      requestId: globalThis.crypto.randomUUID(),
    });
    expect(
      await host.runtime.localServers.options.store.installationsForPlugin(installed.id),
    ).toEqual([]);
    expect(
      await host.runtime.localServers.options.store.localMcp.list(server.installationId),
    ).toEqual([]);
    expect(
      await host.store.database
        .selectFrom("runnerPluginDataRemovals")
        .select("runnerId")
        .where("pluginId", "=", installed.id)
        .execute(),
    ).toEqual(expect.arrayContaining([{ runnerId: capable.runnerId }, { runnerId: old.runnerId }]));
    expect(
      await new IntegrationPlatformStore(host.store.database).plugins.pendingDataRemovals(),
    ).toEqual([]);
    expect(remove).not.toHaveBeenCalled();
    await dispatch({
      idempotencyKey: globalThis.crypto.randomUUID(),
      type: "plugin.remove",
      pluginId: installed.id,
    });
    await vi.waitFor(
      () =>
        expect(remove, "Attached capable Runner did not receive cleanup").toHaveBeenCalledTimes(1),
      { timeout: 10_000 },
    );
    await capable.disconnectModule();
    const store = new IntegrationPlatformStore(host.store.database);
    expect(await store.plugins.pendingDataRemovals()).toHaveLength(2);
    expect(oldRemove).not.toHaveBeenCalled();
    await expect(readFile(join(hostData, "pairing"))).rejects.toMatchObject({ code: "ENOENT" });
    await capable.reconnectModule();
    await vi.waitFor(
      async () => {
        expect(
          await store.plugins.pendingDataRemovals(capable.runnerId),
          "Runner did not confirm plugin data removal after reattach",
        ).toEqual([]);
      },
      { timeout: 10_000 },
    );
    expect(remove).toHaveBeenCalledWith(installed.id);
    await expect(readFile(join(data, "pairing"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await store.plugins.pendingDataRemovals(old.runnerId)).toHaveLength(1);
    // A crash after commit can leave the Host directory, as can a failed pre-commit install.
    await mkdir(hostData, { recursive: true });
    await writeFile(join(hostData, "pairing"), "stranded");
    const packageData = join(host.config.dataDirectory, "plugins", "data", "packages");
    await mkdir(packageData, { recursive: true });
    await writeFile(join(packageData, "snapshot"), "retained");
    const survivorId = globalThis.crypto.randomUUID();
    await store.plugins.install({
      id: survivorId,
      name: "survivor",
      actorUserId: host.ownerId,
      source: {},
      digest: "one",
      packageFormat: "test",
      manifest: { name: "survivor" },
    });
    const survivorData = join(host.config.dataDirectory, "plugins", "data", survivorId);
    await mkdir(survivorData);
    await writeFile(join(survivorData, "pairing"), "retained");
    // Simulate a lost confirmation: the next attachment must repeat safely.
    await host.store.database
      .insertInto("runnerPluginDataRemovals")
      .values({ runnerId: capable.runnerId, pluginId: installed.id })
      .execute();
    await capable.disconnectModule();
    await capable.reconnectModule();
    await vi.waitFor(
      () =>
        expect(remove, "Cleanup was not re-sent on the next attachment").toHaveBeenCalledTimes(3),
      { timeout: 10_000 },
    );
    await vi.waitFor(
      async () =>
        expect(
          await store.plugins.pendingDataRemovals(capable.runnerId),
          "Repeat cleanup was not confirmed",
        ).toEqual([]),
      { timeout: 10_000 },
    );
    for (const close of closers.splice(0).reverse()) await close();
    await host.runtime.close();
    const restarted = await ownTestDatabaseProducer(database.url, () =>
      createHostRuntime(host.config, { logger: false }),
    );
    closers.push(() => restarted.close());
    await restarted.listen();
    await expect(readFile(join(hostData, "pairing"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(packageData, "snapshot"), "utf8")).toBe("retained");
    expect(await readFile(join(survivorData, "pairing"), "utf8")).toBe("retained");
  } finally {
    for (const close of closers.reverse()) await close();
    await host.close();
    await rm(work, { recursive: true, force: true });
  }
}, 60_000);
