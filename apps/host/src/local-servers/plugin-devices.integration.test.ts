import { randomBytes, randomUUID } from "node:crypto";
import { createDeviceServices } from "../devices/device-services.test-support.js";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { pluginReads } from "@opensteer/protocol";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access/host";
import { IntegrationPlatformStore, personalComputerGrant } from "@opensteer/database";
import {
  enrollTestRunner,
  describeStore,
  reachOnlyModules,
} from "@opensteer/database/test-support/store";
import { executeDeviceAdministration } from "../devices/device-administration.js";
import { ComputerAppHub } from "../computer-apps/computer-app-hub.js";
import {
  connectCallerMachine,
  startPrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { testRpcData } from "../server/test-host-api-request.js";

function offlineComputerApps() {
  return new ComputerAppHub({ knownDefinitionIds: () => new Set(), onChanged: () => undefined });
}

describeStore("plugin devices", (test) => {
  test("agent installs retain their nearest task, personal devices and refresh setup task context", async ({
    storeFixture: f,
  }) => {
    const run = await f.createRunFixture("plugin-device");
    const pluginComputerId = createId("runner");
    await f.enablePersonalRemoteAccess();
    await enrollTestRunner(f.store, {
      allowedModules: personalComputerGrant,
      modules: reachOnlyModules,
      createdBy: run.userId,
      runnerKind: "local",
      runnerId: pluginComputerId,
      environmentId: createId("environment"),
      name: "Plugin computer",
      tokenSuffix: "initial-plugin-device",
    });
    const platform = new IntegrationPlatformStore(f.database);
    const directory = await mkdtemp(join(tmpdir(), "opensteer-plugin-device-"));
    const changed = vi.fn();
    const service = createDeviceServices({
      store: platform,
      dataDirectory: directory,
      definitions: [],
      listConnections: async () => [],
      computerApps: offlineComputerApps(),
      isRunnerConnected: () => false,
      secretVault: new AesGcmSecretVault(
        new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
      ),

      onConnectionsChanged: changed,
    });
    try {
      const pluginDirectory = join(directory, "source");
      await mkdir(pluginDirectory);

      const parent = await f.database
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", run.thread.id)
        .executeTakeFirstOrThrow();
      const child = {
        ...parent,
        id: createId("thread"),
        parentThreadId: run.thread.id,
        title: "Child",
      };
      await f.database.insertInto("threads").values(child).execute();
      const input = {
        actorUserId: run.userId,
        directory: pluginDirectory,
        registration: {
          name: "camera-fixture",
          device: { name: "Main Bedroom Apple TV", kind: "tv" },
          launch: { command: "node", args: ["server.cjs"] },
        },

        runnerId: pluginComputerId,
        threadId: child.id,
        requestId: randomUUID(),
      };
      const installed = await service.installAgentPlugin(input);
      const pluginId = installed.installation.pluginId!;
      expect(installed.installation.title).toBe("Main Bedroom Apple TV");
      expect((await platform.plugins.list())[0]?.setupThreadId).toBe(run.thread.id);
      const devices = await platform.settings.otherDevices(run.userId, [
        { id: pluginComputerId, name: "Computer", status: "offline" },
      ]);
      const serverStatus = await f.database
        .selectFrom("pluginServers")
        .select(["pluginId", "lastError as statusDetail"])
        .executeTakeFirstOrThrow();
      expect(serverStatus.pluginId).not.toBe(pluginId);
      expect(serverStatus.statusDetail).not.toBeNull();
      expect(devices).toMatchObject([
        {
          pluginId: serverStatus.pluginId,
          name: "Main Bedroom Apple TV",
          kind: "tv",
          computer: { id: pluginComputerId, status: "offline" },
          issue: serverStatus.statusDetail,
          setupThreadId: run.thread.id,
        },
      ]);
      expect(await platform.listComputerAppSetupRequests(run.userId)).toEqual([]);
      const secondTask = { ...parent, id: createId("thread"), title: "Second task" };
      secondTask.lineageRootThreadId = secondTask.id;
      await f.database.insertInto("threads").values(secondTask).execute();
      await service.installAgentPlugin({
        ...input,
        threadId: secondTask.id,
        requestId: randomUUID(),
      });
      expect((await platform.plugins.list())[0]?.versions).toHaveLength(1);
      expect((await platform.plugins.list())[0]?.setupThreadId).toBe(secondTask.id);
      expect(await platform.listComputerAppSetupRequests(run.userId)).toEqual([]);
      await writeFile(join(pluginDirectory, "server.cjs"), "// Updated device server\n");
      await service.installAgentPlugin({
        ...input,
        threadId: run.thread.id,
        requestId: randomUUID(),
      });
      expect((await platform.plugins.list())[0]).toMatchObject({ setupThreadId: run.thread.id });
      expect((await platform.plugins.list())[0]?.versions).toHaveLength(2);
      const moved = { runnerId: createId("runner"), userId: run.userId };
      await f.enablePersonalRemoteAccess();
      await enrollTestRunner(f.store, {
        allowedModules: personalComputerGrant,
        modules: reachOnlyModules,
        createdBy: run.userId,
        runnerKind: "local",
        runnerId: moved.runnerId,
        environmentId: createId("environment"),
        name: "Second computer",
        tokenSuffix: "moved-device",
      });
      await f.database
        .updateTable("runners")
        .set({ revokedAt: new Date() })
        .where("id", "=", pluginComputerId)
        .execute();
      await service.installAgentPlugin({
        ...input,
        runnerId: moved.runnerId,
        requestId: randomUUID(),
      });
      expect(
        await f.database
          .selectFrom("runnerPluginDataRemovals")
          .selectAll()
          .where("runnerId", "=", pluginComputerId)
          .where("pluginId", "=", pluginId)
          .execute(),
      ).toHaveLength(1);
      expect(await platform.plugins.pendingDataRemovals(pluginComputerId)).toEqual([]);

      const [beforeReplacement] = await platform.localMcp.list(installed.installation.id);
      await service.installAgentPlugin({
        ...input,
        registration: {
          ...input.registration,
          launch: { command: "node", args: ["replacement.cjs"] },
        },
        runnerId: moved.runnerId,
        requestId: randomUUID(),
      });
      // A late report from the replaced launch must not overwrite the current server.
      expect(beforeReplacement).toBeDefined();
      const servers = await platform.localMcp.list(installed.installation.id);
      expect(servers).toHaveLength(1);
      const [current] = servers;
      expect(current?.launchDigest).not.toBe(beforeReplacement!.launchDigest);
      await platform.localMcp.requestState(moved.userId, current!.id, true);
      await platform.localMcp.recordFailure({
        serverId: beforeReplacement!.id,
        launchDigest: beforeReplacement!.launchDigest,
        detail: "Old failure",
      });
      expect((await platform.localMcp.get(current!.id))?.statusDetail).not.toContain("Old failure");
      await platform.localMcp.requestState(moved.userId, current!.id, false);
      const currentDevice = (
        await platform.settings.otherDevices(run.userId, [
          { id: pluginComputerId, name: "Old", status: "offline" },
          { id: moved.runnerId, name: "New", status: "online" },
        ])
      )[0];
      expect(currentDevice?.computer?.id).toBe(moved.runnerId);
      expect(currentDevice?.issue).toContain("Stopped");
      expect(currentDevice?.issue).not.toContain("Old failure");
      const personViewer = run.userId;

      const person = await service.installAgentPlugin({
        actorUserId: personViewer,
        directory: pluginDirectory,
        registration: {
          name: "person-camera-fixture",
          device: { name: "Person camera", kind: "camera" },
          launch: { command: "node", args: ["server.cjs"] },
        },
        runnerId: moved.runnerId,
        requestId: randomUUID(),
      });
      const personId = person.installation.pluginId!;
      expect(
        (await platform.plugins.list()).find((p) => p.id === personId)?.setupThreadId,
      ).toBeNull();
      await platform.plugins.recordSetupThread(personId, run.thread.id);
      await writeFile(join(pluginDirectory, "server.cjs"), "// Person updated device server\n");
      await service.installAgentPlugin({
        actorUserId: personViewer,
        directory: pluginDirectory,
        registration: {
          name: "person-camera-fixture",
          device: { name: "Person camera", kind: "camera" },
          launch: { command: "node", args: ["server.cjs"] },
        },
        runnerId: moved.runnerId,
        requestId: randomUUID(),
      });
      expect((await platform.plugins.list()).find((p) => p.id === personId)?.setupThreadId).toBe(
        run.thread.id,
      );
      const personRegistry = await f.database
        .selectFrom("pluginRegistryPlugins")
        .select(["id", "source"])
        .where(({ eb }) => eb("source", "@>", { packageId: personId }))
        .executeTakeFirstOrThrow();
      expect(
        (await platform.settings.otherDevices(personViewer, [])).find(
          (p) => p.pluginId === personRegistry.id,
        )?.setupThreadId,
      ).toBe(run.thread.id);
      const registryRow = await f.database
        .selectFrom("pluginRegistryPlugins")
        .select(["id", "source"])
        .where(({ eb }) => eb("source", "@>", { packageId: pluginId }))
        .executeTakeFirstOrThrow();
      await f.database
        .updateTable("pluginRegistryPlugins")
        .set({
          source: {
            ...registryRow.source,
            installation: { ...installed.installation, id: pluginId, name: "legacy-data-name" },
          },
        })
        .where("id", "=", registryRow.id)
        .execute();
      const legacy = join(directory, "plugins", "data", "legacy-data-name");
      await mkdir(legacy, { recursive: true });
      await writeFile(join(legacy, "pairing"), "retained");
      const orphan = join(directory, "plugins", "data", "failed-install");
      await mkdir(orphan);
      await writeFile(join(orphan, "pairing"), "stranded");
      await service.localServers.recoverPluginData();
      expect(await readFile(join(legacy, "pairing"), "utf8")).toBe("retained");
      await expect(readFile(join(orphan, "pairing"))).rejects.toMatchObject({ code: "ENOENT" });

      // The legacy registry migration could give devices with the same package distinct plugin IDs.
      await f.database
        .updateTable("pluginRegistryPlugins")
        .set({ source: { ...personRegistry.source, packageId: pluginId } })
        .where("id", "=", personRegistry.id)
        .execute();
      await f.database
        .updateTable("pluginServers")
        .set({ status: "needs-attention", lastError: "Person camera unavailable" })
        .where("pluginId", "=", personRegistry.id)
        .execute();
      const sharedPackageDevices = await platform.settings.otherDevices(personViewer, []);
      expect(sharedPackageDevices).toHaveLength(2);
      expect(sharedPackageDevices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pluginId: serverStatus.pluginId,
            name: "Main Bedroom Apple TV",
            issue: currentDevice?.issue,
          }),
          expect.objectContaining({
            pluginId: personRegistry.id,
            name: "Person camera",
            issue: "Person camera unavailable",
          }),
        ]),
      );
    } finally {
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("removal and canRemove require the personal owner and preserve data on refusal", async ({
    storeFixture: f,
  }) => {
    const run = await f.createRunFixture("device-remove");
    const platform = new IntegrationPlatformStore(f.database);
    const foreign = createId("user");
    const directory = await mkdtemp(join(tmpdir(), "plugin-removal-authority-"));
    const computerApps = offlineComputerApps();
    const removeRunnerData = vi
      .spyOn(computerApps, "removePluginData")
      .mockResolvedValue(undefined);
    const service = createDeviceServices({
      store: platform,
      dataDirectory: directory,
      definitions: [],
      listConnections: async () => [],
      computerApps,
      isRunnerConnected: () => false,
      secretVault: new AesGcmSecretVault(
        new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
      ),

      onConnectionsChanged: () => undefined,
    });
    try {
      const source = join(directory, "source");
      await mkdir(source);

      const install = () =>
        service.installAgentPlugin({
          actorUserId: run.userId,

          runnerId: run.runnerId,
          directory: source,
          registration: { name: "removable", launch: { command: "node" } },
          requestId: randomUUID(),
        });
      const installed = await install(),
        pluginId = installed.installation.pluginId!;
      const data = join(directory, "plugins", "data", pluginId, "pairing");
      await writeFile(data, "retained");
      await expect(
        platform.plugins.assertCanRemove(pluginId, { userId: run.userId }),
      ).resolves.toBeUndefined();
      await expect(
        platform.plugins.assertCanRemove(pluginId, { userId: foreign }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        executeDeviceAdministration(
          { devices: service.devices, localServers: service.registry },
          { userId: foreign },
          { type: "plugin.remove", pluginId, idempotencyKey: "denied" },
          "denied",
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect((await platform.plugins.list()).some((p) => p.id === pluginId)).toBe(true);
      expect(
        (await platform.listInstallations()).some((i) => i.id === installed.installation.id),
      ).toBe(true);
      expect(await readFile(data, "utf8")).toBe("retained");
      expect(await f.database.selectFrom("runnerPluginDataRemovals").selectAll().execute()).toEqual(
        [],
      );
      expect(removeRunnerData).not.toHaveBeenCalled();
      await executeDeviceAdministration(
        { devices: service.devices, localServers: service.registry },
        { userId: run.userId },
        { type: "plugin.remove", pluginId, idempotencyKey: "remove" },
        "remove",
      );
      expect((await platform.plugins.list()).some((p) => p.id === pluginId)).toBe(false);
      expect((await platform.listInstallations()).some((i) => i.pluginId === pluginId)).toBe(false);
      await expect(readFile(data)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

// Runner detail is available once the unified plugin read contract lands.
it.runIf("server" in pluginReads["plugins.get"].output.shape)(
  "opens a device plugin from its Devices overview ID",
  async ({ onTestFinished }) => {
    const database = await cloneTestDatabase("host");
    onTestFinished(() => database.drop());
    const host = await startPrivateMachineHost(database.url, { logger: false });
    onTestFinished(() => host.close());
    const machine = await connectCallerMachine(host, {
      token: host.hostingRunnerEnrollmentToken,
      name: "Device plugin computer",
    });
    onTestFinished(() => machine.close());
    const source = join(host.config.dataDirectory, "device-plugin-source");
    await mkdir(source);
    await host.runtime.localServers.installPackage({
      actorUserId: host.ownerId,
      directory: source,
      registration: {
        name: "device-plugin-rpc",
        device: { name: "Entry camera", kind: "camera" },
        launch: { command: "node", args: ["server.cjs"] },
      },
      runnerId: machine.runnerId,
      requestId: randomUUID(),
    });
    const owner = { headers: host.ownerHeaders };
    const overview = await testRpcData(host.origin, "devices.overview.get", {}, owner);
    const device = overview.otherDevices?.find(({ name }) => name === "Entry camera");
    if (!device) throw new Error("Entry camera was absent from the Devices overview");
    const detail = await testRpcData(
      host.origin,
      "plugins.get",
      { pluginId: device.pluginId },
      owner,
    );
    expect(detail.plugin.id).toBe(device.pluginId);
  },
);
