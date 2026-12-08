import {
  createDatabase,
  IntegrationInstallStore,
  withPersonalTransaction,
} from "@opensteer/database";
import {
  pluginPackageFormat,
  readPluginSnapshot,
  readVerifiedPluginSnapshot,
} from "@opensteer/agent-plugins";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import type { LocalMcpLaunch } from "@opensteer/integration-core/local-mcp";
import { sql } from "kysely";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { LocalMcpServers } from "@opensteer/runner";
import { createId, DeviceIdSchema, type RequestId } from "@opensteer/core";
import { computer_list, local_server_add } from "@opensteer/agent-tools/tools";
import { DeviceDriverResolver } from "../computer-use/device-drivers.js";
import { ComputerMcpTransport } from "./computer-mcp-transport.js";
import { DeviceService } from "../devices/device-service.js";
import { LocalServerService } from "./local-server-service.js";
import { testRpcData } from "../server/test-host-api-request.js";
import {
  connectComputerAppMachine,
  expectPluginSettingRefusal,
  integrationGateway,
  pluginPath,
} from "../runtime/computer-apps.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  resetMachineAccessDatabase,
  startMachineAccessWireHost,
  type MachineAccessHost,
} from "../runtime/machine-access-protocol.test-support.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;
let databaseUrl = "postgres://unconfigured";

integration("local servers as plugin tools", () => {
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
    databaseUrl = database.url;
  }, 120_000);
  afterAll(async () => {
    await database?.drop();
  }, 120_000);
  beforeEach(async () => resetMachineAccessDatabase(databaseUrl));
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
  }, 60_000);

  it("refuses local server registration and removal when authorization ends", async () => {
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Caller",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => caller.close());
    const computer = await connectComputerAppMachine(host, []);
    closers.unshift(() => computer.close());
    const run = await dispatchCallerRun(host, caller, {
      key: "register",
      title: "Register a server",
    });
    closers.unshift(() => run.complete());

    const registry = host.runtime.localServers;
    const actor = { userId: host.ownerId, threadId: run.threadId };
    const input = {
      name: "fixture-refused",
      computerId: DeviceIdSchema.parse(computer.runnerId),
      url: "http://127.0.0.1:12345/mcp",
    };
    const ended = new Error("Call ended");
    const authorize = async () => {
      await sql`select 1`.execute(host.store.database);
      throw ended;
    };
    const record = async () => ({
      plugins: await registry.options.store.plugins.list(),
      installations: await registry.options.store.listInstallations(),
      servers: await registry.options.store.localMcp.list(),
    });
    const before = await record();
    await expect(registry.add(actor, input, randomUUID(), { checkLive: authorize })).rejects.toBe(
      ended,
    );
    expect(await record()).toEqual(before);

    await registry.add(actor, input, randomUUID());
    const registered = await record();
    expect(registered.servers).toHaveLength(before.servers.length + 1);
    await expect(
      registry.remove(actor, input.name, randomUUID(), { checkLive: authorize }),
    ).rejects.toBe(ended);
    expect(await record()).toEqual(registered);
  });

  it.each([
    ["add", "the Run grant is revoked", "Run tool authority has ended"],
    ["add unchanged", "the Run grant is revoked", "Run tool authority has ended"],
    ["remove", "the Run grant is revoked", "Run tool authority has ended"],
    ["add", "the task mode is lowered", "Changing settings requires full-access"],
  ] as const)(
    "refuses to %s a local server when %s while waiting for the personal fence",
    async (mutation, change, refusal) => {
      const host = await startMachineAccessWireHost(databaseUrl, {
        remoteAccess: true,
        manualRunner: true,
      });
      closers.unshift(() => host.close());
      const caller = await connectCallerMachine(host, {
        name: "Caller",
        token: host.hostingRunnerEnrollmentToken,
      });
      closers.unshift(() => caller.close());
      const computer = await connectComputerAppMachine(host, []);
      closers.unshift(() => computer.close());
      const run = await dispatchCallerRun(host, caller, {
        key: "register",
        title: "Register a server",
      });
      closers.unshift(() => run.complete());
      const gateway = await integrationGateway(run.integrationTools);
      closers.unshift(() => gateway.close());

      const registration = {
        name: "fixture-fence",
        computerId: DeviceIdSchema.parse(computer.runnerId),
        url: "http://127.0.0.1:12345/mcp",
      };
      if (mutation !== "add") await gateway.call("local_server_add", registration);

      const store = host.runtime.localServers.options.store;
      const operationKey = randomUUID();
      const record = async () => ({
        plugins: await store.plugins.list(),
        installations: await store.listInstallations(),
        servers: await store.localMcp.list(),
        commands: await host.store.database
          .selectFrom("commands")
          .selectAll()
          .where("type", "in", ["local-server.add", "local-server.remove"])
          .orderBy("id")
          .execute(),
      });
      const before = await record();
      await using other = createDatabase({ connectionString: databaseUrl, maxConnections: 1 });
      const { result } = await withPersonalTransaction(other, async (transaction) => {
        const result =
          mutation === "remove"
            ? gateway.call("local_server_remove", { name: registration.name, operationKey })
            : gateway.call("local_server_add", { ...registration, operationKey });
        void result.catch(() => undefined);
        await vi.waitFor(
          async () => {
            await sql`select pg_stat_clear_snapshot()`.execute(transaction);
            const { rows } = await sql<{ waiting: boolean }>`
            select exists (
              select 1 from pg_stat_activity
              where datname = current_database()
                and query like '%client_sync_state%'
                and pg_backend_pid() = any(pg_blocking_pids(pid))
            ) as waiting
          `.execute(transaction);
            expect(rows[0]?.waiting).toBe(true);
          },
          { timeout: 10_000 },
        );
        if (change === "the task mode is lowered") {
          await transaction
            .updateTable("threads")
            .set({ accessMode: "auto" })
            .where("id", "=", run.threadId)
            .returning("id")
            .executeTakeFirstOrThrow();
        } else {
          await transaction
            .updateTable("grants")
            .set({ status: "revoked", revokedAt: new Date(), revokedReason: "stopped" })
            .where("runId", "=", run.runId)
            .where("status", "=", "active")
            .returning("id")
            .executeTakeFirstOrThrow();
        }
        return { result };
      });

      await expect(result).rejects.toThrow(refusal);
      expect(await record()).toEqual(before);
    },
  );

  it("places and lists a local server by Device ID and waits for its opening before uninstall", async () => {
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Caller",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => caller.close());
    const computer = await connectComputerAppMachine(host, []);
    closers.unshift(() => computer.close());
    const id = createId("device");
    const phoneId = createId("device");
    const database = host.store.database;
    await database.transaction().execute(async (tx) => {
      const driver = await tx
        .selectFrom("deviceDrivers")
        .selectAll()
        .where("runnerId", "=", computer.runnerId)
        .where("role", "=", "self")
        .executeTakeFirstOrThrow();
      const device = await tx
        .selectFrom("devices")
        .selectAll()
        .where("id", "=", driver.deviceId)
        .executeTakeFirstOrThrow();
      await tx
        .insertInto("devices")
        .values([
          { ...device, id, name: "Second Mac" },
          { ...device, id: phoneId, name: "Screen-only iPhone", kind: "phone", platform: "ios" },
        ])
        .execute();
      await tx
        .updateTable("deviceDrivers")
        .set({ deviceId: id })
        .where("deviceId", "=", driver.deviceId)
        .where("role", "=", "self")
        .execute();
      await tx
        .insertInto("deviceDrivers")
        .values({ ...driver, deviceId: phoneId, role: "screen" })
        .execute();
    });
    const run = await dispatchCallerRun(host, caller, { key: "place", title: "Place the server" });
    closers.unshift(() => run.complete());
    const gateway = await integrationGateway(run.integrationTools);
    closers.unshift(() => gateway.close());
    const { computers } = computer_list.output.parse(await gateway.call("computer_list", {}));
    const byName = (name: string) =>
      DeviceIdSchema.parse(computers.find((computer) => computer.name === name)?.computerId);
    const computerId = byName("Second Mac");
    expect(computerId).toBe(id);
    const launch = { name: "fixture-placement", url: "http://127.0.0.1:12345/mcp" };
    expect(await gateway.call("local_server_add", { ...launch, computerId })).toMatchObject({
      server: { computerId: id, state: "waiting" },
    });
    expect(await gateway.call("local_server_list", {})).toMatchObject({
      servers: [{ name: launch.name, computerId: id }],
    });
    await expect(
      gateway.call("local_server_add", {
        ...launch,
        name: "wrong-device",
        computerId: byName("Screen-only iPhone"),
      }),
    ).rejects.toThrow(/screen-only Device cannot run a server/u);
    const servers = await host.runtime.localServers.options.store.localMcp.list();
    expect(servers).toMatchObject([{ runnerId: computer.runnerId }]);
    const [installed] = servers;
    if (!installed) throw new Error("Placement fixture did not install");
    expect(
      await testRpcData(
        host.origin,
        "plugins.local.get",
        { id: `app_server_${installed.id}` },
        {
          headers: host.ownerHeaders,
        },
      ),
    ).toMatchObject({ waitingForLaunchApproval: true });

    const hub = host.runtime.computerApps;
    const openingEntered = Promise.withResolvers<void>();
    const releaseOpening = Promise.withResolvers<void>();
    const pauseOpen = vi.spyOn(hub, "requireAgentAccess").mockImplementationOnce(async () => {
      openingEntered.resolve();
      await withTimeout(releaseOpening.promise, 10_000, {
        timeoutError: () => new Error("The opening MCP session was never released"),
      });
    });
    const opened = vi.spyOn(hub, "openMcpSession").mockResolvedValueOnce({
      close: async () => {},
      send: async () => {},
    });
    const target = {
      authorize: async () => {},
      deviceId: computerId,
      runnerId: computer.runnerId,
      serverId: installed.id,
      launch: installed.launch,
      secrets: {},
    };
    const transport = new ComputerMcpTransport(hub, target);
    const opening = transport.start();
    void opening.catch(() => {});
    try {
      await withTimeout(openingEntered.promise, 10_000, {
        timeoutError: () => new Error("The MCP session did not reach the Runner access lookup"),
      });
      const queued = Promise.withResolvers<"queued" | "uninstalled">();
      const admit = DeviceDriverResolver.prototype.withAdmission;
      const admission = vi
        .spyOn(DeviceDriverResolver.prototype, "withAdmission")
        .mockImplementation(function (this: DeviceDriverResolver, id, action) {
          if (id === computerId) queued.resolve("queued");
          return admit.call(this, id, action);
        });
      const uninstall = IntegrationInstallStore.prototype.uninstall;
      const mutation = vi
        .spyOn(IntegrationInstallStore.prototype, "uninstall")
        .mockImplementationOnce(function (this: IntegrationInstallStore, input) {
          queued.resolve("uninstalled");
          return uninstall.call(this, input);
        });
      const removing = gateway.call("local_server_remove", { name: launch.name });
      void removing.catch(() => {});
      try {
        expect(
          await withTimeout(queued.promise, 10_000, {
            timeoutError: () => new Error("Uninstall did not reach admission or storage"),
          }),
        ).toBe("queued");
        expect(mutation).not.toHaveBeenCalled();
      } finally {
        releaseOpening.resolve();
        admission.mockRestore();
        try {
          await removing;
        } finally {
          mutation.mockRestore();
        }
      }
      expect(opened).toHaveBeenCalledOnce();
    } finally {
      releaseOpening.resolve();
      try {
        await opening;
      } finally {
        await transport.close();
        pauseOpen.mockRestore();
        opened.mockRestore();
      }
    }
    expect(await gateway.call("local_server_list", {})).toEqual({ servers: [] });

    // Lose the first responses, then let the person replace the registration.
    const add = (args: Record<string, unknown>) =>
      gateway
        .call("local_server_add", args)
        .then(local_server_add.output.required({ server: true }).parse);
    const input = { ...launch, computerId, operationKey: randomUUID() };
    const removal = { name: launch.name, operationKey: randomUUID() };
    const first = await add(input);
    await expect(gateway.call("local_server_remove", removal)).resolves.toEqual({ ok: true });
    const replacement = await add({
      ...input,
      url: "http://127.0.0.1:12346/mcp",
      operationKey: randomUUID(),
    });
    expect(replacement.server.pluginId).not.toBe(first.server.pluginId);
    await expect(gateway.call("local_server_remove", removal)).resolves.toEqual({ ok: true });
    await expect(gateway.call("local_server_list", {})).resolves.toEqual({
      servers: [replacement.server],
    });
    await expect(add(input)).resolves.toEqual(first);
    await expect(gateway.call("local_server_list", {})).resolves.toEqual({
      servers: [replacement.server],
    });
    for (const [tool, args] of [
      ["local_server_add", { ...input, url: "http://127.0.0.1:12347/mcp" }],
      ["local_server_remove", { ...removal, name: "other-server" }],
    ] as const)
      expect(await gateway.callRaw(tool, args)).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "conflict" } },
      });
    const [pending] = await database
      .selectFrom("computerAppSetupRequests")
      .select(["id"])
      .where("kind", "=", "server")
      .execute();
    if (!pending) throw new Error("No approval for the replacement server");
    await host.runtime.localServers.options.store.localMcp.decline({
      actorUserId: host.ownerId,
      runnerId: computer.runnerId,
      setupRequestId: pending.id,
    });
    await expect(gateway.call("local_server_list", {})).resolves.toMatchObject({
      servers: [
        {
          state: "declined",
          detail:
            "The computer's owner declined running it there. Register it again with local_server_add to ask again.",
        },
      ],
    });
  }, 60_000);

  it("names a renamed duplicate by its plugin's name wherever an agent finds it", async () => {
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Caller",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => caller.close());
    const computer = await connectComputerAppMachine(host, []);
    closers.unshift(() => computer.close());
    const run = await dispatchCallerRun(host, caller, { key: "twins", title: "Two of a name" });
    closers.unshift(() => run.complete());
    const gateway = await integrationGateway(run.integrationTools);
    closers.unshift(() => gateway.close());
    const add = (url: string) =>
      gateway.call("local_server_add", { name: "twin", computerId: computer.runnerId, url });
    await add("http://127.0.0.1:12351/mcp");
    // What migration 0036 leaves when one person had two plugins of one name: the later is
    // renamed, while its package manifest still says the old name.
    await host.store.database
      .updateTable("plugins")
      .set({ name: "twin-000000bb" })
      .where("name", "=", "twin")
      .execute();
    await add("http://127.0.0.1:12352/mcp");
    const { servers } = (await gateway.call("local_server_list", {})) as {
      servers: { name: string; path: string }[];
    };
    expect(servers.map(({ name }) => name).toSorted()).toEqual(["twin", "twin-000000bb"]);
    const { local } = (await gateway.call("opensteer_plugin_list", {})) as {
      local: { id: string; slug: string }[];
    };
    for (const server of await host.runtime.localServers.options.store.localMcp.list()) {
      const listed = servers.find(({ name }) => name === server.pluginName);
      const found = local.find(({ id }) => id === `app_server_${server.id}`);
      expect(listed?.path).toContain(`"${found?.slug}"`);
    }
  }, 60_000);

  it("asks once again after an update for a server allowed before it, listing its tools blocked meanwhile", async () => {
    const work = await mkdtemp(join(tmpdir(), "opensteer-local-server-upgrade-"));
    closers.push(() => rm(work, { recursive: true, force: true }));
    const program = await pairingServer(work);
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Caller",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => caller.close());
    const localMcp = new LocalMcpServers({ stateDirectory: join(work, "runner-state") });
    const computer = await connectComputerAppMachine(host, [], { desktop: { localMcp } });
    closers.unshift(() => computer.close());
    const run = await dispatchCallerRun(host, caller, { key: "upgrade", title: "Use the TV" });
    closers.unshift(() => run.complete());
    const gateway = await integrationGateway(run.integrationTools);
    closers.unshift(() => gateway.close());
    const added = (await gateway.call("local_server_add", {
      name: "tv",
      computerId: computer.runnerId,
      launch: { command: "node", args: [program] },
    })) as { server: { path: string } };
    const status = `${added.server.path}.status`;
    const namespace = /"([^"]+)"/u.exec(status)![1]!;
    const database = host.store.database;
    const allow = async () => {
      const setup = await vi.waitFor(
        async () => {
          const row = await database
            .selectFrom("computerAppSetupRequests")
            .select("id")
            .where("kind", "=", "server")
            .executeTakeFirst();
          expect(row, "The launch approval did not open").toBeDefined();
          return row!;
        },
        { timeout: 10_000 },
      );
      expect(
        await computer.answer(setup.id, { setupRequestId: setup.id, kind: "allow" }),
      ).toMatchObject({ kind: "allowed" });
    };
    const callable = () =>
      vi.waitFor(
        async () =>
          expect(
            await gateway.callRaw("plugin_call", {
              calls: { path: status, input: { caller: "upgrade", mode: "call" } },
            }),
          ).toMatchObject({ structuredContent: { ready: true } }),
        { timeout: 30_000 },
      );
    await allow();
    const installed = await vi.waitFor(
      async () => {
        const row = await database
          .selectFrom("integrationServers")
          .select(["id", "installationId", "status", "transport"])
          .executeTakeFirstOrThrow();
        expect(row.status, "The approved server was not discovered").toBe("active");
        return row;
      },
      { timeout: 15_000 },
    );
    await dispatch(host, {
      type: "integration.grant.create",
      input: {
        access: "read-write",
        alias: "TV",
        connectionId: null,
        installationId: installed.installationId,
        isDefault: true,
      },
    });
    await callable();

    // As a release before package formats were recorded left it: the same files, stored and
    // allowed under that release's digest of them, which no reader accepts now.
    const packages = join(host.runtime.localServers.options.dataDirectory, "plugins/data/packages");
    const transport = installed.transport as { launch: LocalMcpLaunch };
    const digest = transport.launch.packageDigest!;
    const files = await readPluginSnapshot(join(packages, digest));
    const hash = createHash("sha256");
    for (const file of files.toSorted((left, right) => left.path.localeCompare(right.path)))
      hash.update(file.path).update("\0").update(String(file.mode)).update("\0").update(file.bytes);
    const earlier = hash.digest("hex");
    await rename(join(packages, digest), join(packages, earlier));
    const launch = { ...transport.launch, packageDigest: earlier };
    await database
      .updateTable("pluginVersions")
      .set({ digest: earlier, packageFormat: null })
      .where("digest", "=", digest)
      .execute();
    await sql`update integration_installations
      set provenance = jsonb_set(provenance, '{snapshotDigest}', to_jsonb(${earlier}::text))
      where id = ${installed.installationId}`.execute(database);
    await sql`update integration_servers
      set transport = jsonb_set(transport, '{launch,packageDigest}', to_jsonb(${earlier}::text)),
        approved_launch_digest = ${localMcpLaunchDigest(launch)}
      where id = ${installed.id}`.execute(database);

    // What the upgraded Host does as it starts.
    const service = host.runtime.localServers.options.localServers as LocalServerService;
    await service.upgradePackages();
    await service.requestLocalServerApprovals();
    await service.upgradePackages();
    const [current] = await host.runtime.localServers.options.store.plugins.current(host.ownerId);
    expect(current?.digest).toBe(digest);
    expect(await readVerifiedPluginSnapshot(join(packages, digest), digest)).toHaveLength(
      files.length,
    );
    expect(
      await database.selectFrom("pluginVersions").select(["digest", "packageFormat"]).execute(),
    ).toEqual(
      expect.arrayContaining([
        { digest: earlier, packageFormat: null },
        { digest, packageFormat: pluginPackageFormat },
      ]),
    );
    expect(await database.selectFrom("pluginVersions").select("id").execute()).toHaveLength(2);
    expect(await gateway.call("local_server_list", {})).toMatchObject({
      servers: [{ name: "tv", state: "waiting" }],
    });
    // Its tools stay listed while it waits, refused with why.
    const waiting = { code: "setup_required", message: expect.stringContaining("approval") };
    expect(await gateway.call("plugin_search", { namespace })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ path: status })]),
      namespaces: [{ blocked: waiting }],
    });
    expect(
      await gateway.callRaw("plugin_call", {
        calls: { path: status, input: { caller: "upgrade", mode: "call" } },
      }),
    ).toMatchObject({ isError: true, structuredContent: { error: waiting } });
    // The person's usual approval, saying why it asks again and nothing about file changes.
    const [setup] = await database
      .selectFrom("computerAppSetupRequests")
      .select("id")
      .where("kind", "=", "server")
      .execute();
    const review = (await testRpcData(
      host.origin,
      "integration.computer.setup.review",
      { setupRequestId: setup!.id },
      { headers: host.ownerHeaders },
    )) as { request: { reason: string } };
    expect(review.request.reason).toMatch(
      /Opensteer was updated since you allowed it, so it needs allowing again\. Allowing it covers this command .* Once allowed, it runs as you on this computer, with your permissions, not in a sandbox\.$/u,
    );
    expect(review.request.reason).not.toMatch(/changed/iu);
    await allow();
    await callable();
  }, 90_000);

  it("is registered by an agent, approved by the owner, asks each caller its own question and is removed with its data", async () => {
    const work = await mkdtemp(join(tmpdir(), "opensteer-local-server-tools-"));
    closers.push(() => rm(work, { recursive: true, force: true }));
    const server = await pairingServer(work);
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Caller",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => caller.close());
    const localMcp = new LocalMcpServers({ stateDirectory: join(work, "runner-state") });
    const computer = await connectComputerAppMachine(host, [], { desktop: { localMcp } });
    closers.unshift(() => computer.close());
    const first = await dispatchCallerRun(host, caller, { key: "pair-a", title: "Pair the TV" });
    closers.unshift(() => first.complete());
    const gateway = await integrationGateway(first.integrationTools);
    closers.unshift(() => gateway.close());

    // The agent registers the server on the Mac; nothing runs until its owner approves.
    const added = await gateway.call("local_server_add", {
      name: "tv",
      computerId: computer.runnerId,
      launch: { command: "node", args: [server] },
      device: { name: "Living room TV", kind: "tv" },
    });
    expect(added).toMatchObject({
      server: {
        name: "tv",
        path: expect.stringMatching(/^tools\["local-tv-[0-9a-f]{8}"\]$/u),
        kind: "program",
        state: "waiting",
      },
    });
    const pair = `${(added as { server: { path: string } }).server.path}.pair`;
    expect(
      await gateway.call("local_server_add", {
        name: "tv",
        computerId: computer.runnerId,
        launch: { command: "node", args: [server] },
        device: { name: "Living room TV", kind: "tv" },
      }),
    ).toEqual(added);
    expect(await host.store.database.selectFrom("plugins").select("id").execute()).toHaveLength(1);
    expect(
      await host.store.database.selectFrom("pluginVersions").select("id").execute(),
    ).toHaveLength(1);
    const setup = await vi.waitFor(
      async () => {
        const row = await host.store.database
          .selectFrom("computerAppSetupRequests")
          .select("id")
          .where("kind", "=", "server")
          .executeTakeFirst();
        expect(row, "The launch approval did not open").toBeDefined();
        return row!;
      },
      { timeout: 10_000 },
    );
    expect(
      await computer.answer(setup.id, { setupRequestId: setup.id, kind: "allow" }),
    ).toMatchObject({ kind: "allowed" });
    const installation = await vi.waitFor(
      async () => {
        const row = await host.store.database
          .selectFrom("integrationServers")
          .select(["id", "installationId", "status"])
          .executeTakeFirst();
        expect(row?.status, "The approved server was not discovered").toBe("active");
        return row!;
      },
      { timeout: 15_000 },
    );
    const blocked = await gateway.call("plugin_search", {
      namespace: /"([^"]+)"/u.exec(pair)?.[1],
    });
    // Its saved tools are listed; its namespace says once why none can be called yet, asking
    // for what its changes need. A tool carries a reason only where its own differs from the
    // app's, as its call says it (pluginToolReason): the read asks for reading only. Pin moved
    // with 2601faaec: before it, the read's item said nothing while its call asked for "read".
    expect(blocked).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ path: pair })]),
      namespaces: [
        {
          blocked: {
            code: "access_required",
            message: expect.any(String),
            next: expect.stringContaining('"server":"tv","access":"read-write"'),
          },
        },
      ],
      unavailableApps: [],
    });
    const items = blocked.items as { path: string; blocked?: { code: string; next: string } }[];
    expect(items.find((item) => item.path === pair)?.blocked).toBeUndefined();
    expect(items.filter((item) => item.blocked).map((item) => item.path)).toEqual([
      pair.replace(/\.pair$/u, ".status"),
    ]);
    expect(items.find((item) => item.blocked)?.blocked).toMatchObject({
      code: "access_required",
      next: expect.stringContaining('"server":"tv","access":"read"'),
    });
    await dispatch(host, {
      type: "integration.grant.create",
      input: {
        access: "read",
        alias: "TV",
        connectionId: null,
        installationId: installation.installationId,
        isDefault: true,
      },
    });
    const readable = await gateway.call("plugin_search", {
      namespace: /"([^"]+)"/u.exec(pair)?.[1],
    });
    expect(
      (readable.items as { path: string; blocked?: unknown }[]).find((item) => item.path === pair),
    ).toMatchObject({
      blocked: { code: "access_required", next: expect.stringContaining('"server":"tv"') },
    });
    expect(
      (readable.items as { path: string; blocked?: unknown }[]).find((item) =>
        item.path.endsWith(".status"),
      ),
    ).not.toHaveProperty("blocked");
    expect(
      JSON.stringify(await gateway.callRaw("plugin_call", { calls: { path: pair, input: {} } })),
    ).toContain("app_access_request");
    await expect(readFile(join(work, "calls"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await dispatch(host, {
      type: "integration.grant.create",
      input: {
        access: "read-write",
        alias: "TV",
        connectionId: null,
        installationId: installation.installationId,
        isDefault: true,
      },
    });
    expect(await gateway.call("local_server_list", {})).toMatchObject({
      servers: [{ name: "tv", state: "approved", device: { name: "Living room TV" } }],
    });
    await vi.waitFor(
      async () => {
        const found = await gateway.call("plugin_search", {
          namespace: /"([^"]+)"/u.exec(pair)?.[1],
        });
        expect(JSON.stringify(found), "The server's tools were not listed").toContain(
          JSON.stringify(pair).slice(1, -1),
        );
      },
      { timeout: 30_000 },
    );
    expect(await pluginPath(gateway, "pair", "pair")).toBe(pair);

    const statusPath = pair.replace(/\.pair$/u, ".status");
    const namespace = /"([^"]+)"/u.exec(pair)![1]!;
    for (const [access, path, label] of [
      ["read-only", pair, "Read-only"],
      ["off", statusPath, "Off"],
    ] as const) {
      await dispatch(host, {
        type: "plugins.access.set",
        pluginId: `app_server_${installation.id}`,
        access,
      });
      await expectPluginSettingRefusal(gateway, namespace, path, {}, label);
    }
    await dispatch(host, {
      type: "plugins.access.set",
      pluginId: `app_server_${installation.id}`,
      access: "all",
    });

    const statusResult = {
      content: [
        { type: "text", text: "TV status" },
        { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
        { type: "resource", resource: { uri: "tv://status", text: "ready" } },
      ],
      structuredContent: { ready: true },
    };
    expect(
      await gateway.callRaw("plugin_call", {
        calls: { path: statusPath, input: { caller: "pair-a", mode: "call" } },
      }),
    ).toMatchObject(statusResult);
    expect(
      await gateway.call("plugin_execute", {
        code: `return await ${statusPath}({caller:"pair-a",mode:"execute"});`,
      }),
    ).toMatchObject({ result: { execution: { ok: true, value: statusResult } } });

    // Two tasks call it at once. Each question reaches the person for its own call only.
    const second = await dispatchCallerRun(host, caller, { key: "pair-b", title: "Pair again" });
    closers.unshift(() => second.complete());
    const otherGateway = await integrationGateway(second.integrationTools);
    closers.unshift(() => otherGateway.close());
    const call = (target: typeof gateway, caller: string, mode: string) =>
      target.call("plugin_call", { calls: { path: pair, input: { caller, mode } } });
    const callA = call(gateway, "pair-a", "pair");
    const askedA = await pendingInput(host);
    const callB = call(otherGateway, "pair-b", "pair");
    const answers = (code: string) => ({
      code,
      count: 6723672367236723,
      enabled: true,
      ratio: -13.75,
      room: "Den",
    });
    expect(askedA.runId).toBe(first.runId);
    await respond(host, askedA.id, answers("AB89"));
    const resultA = await settled(callA, gateway);
    const askedB = await pendingInput(host, askedA.id);
    expect(askedB.runId).toBe(second.runId);
    await respond(host, askedB.id, answers("CD34"));
    const resultB = await settled(callB, otherGateway);
    // The server echoes the code's last digits; answered values themselves are redacted.
    const redacted = {
      "****": "paired",
      received: {
        code: "****",
        count: "****************",
        enabled: "****",
        ratio: "******",
        room: "***",
      },
    };
    expect(resultA).toMatchObject({
      result: { execution: { value: { value: { digits: "89", ...redacted } } } },
    });
    expect(resultB).toMatchObject({
      result: { execution: { value: { value: { digits: "34", ...redacted } } } },
    });
    expect(JSON.stringify([resultA, resultB])).not.toMatch(/AB89|CD34/u);
    const localServer = host.runtime.localServers.options.localServers as LocalServerService;
    const beforeQueued = await readFile(join(work, "calls"), "utf8");
    const entered = Promise.withResolvers<void>();
    const releaseTurn = Promise.withResolvers<void>();
    const originalTurn = localServer.inputRequests.turn.bind(localServer.inputRequests);
    const turn = vi
      .spyOn(localServer.inputRequests, "turn")
      .mockImplementationOnce(async (...args) => {
        const release = await originalTurn(...args);
        entered.resolve();
        await withTimeout(releaseTurn.promise, 10000, {
          timeoutError: () => new Error("Queued admission was not released"),
        });
        return release;
      });
    try {
      const queued = gateway.callRaw("plugin_call", {
        calls: { path: pair, input: { caller: "pair-a", mode: "queue-plugin-off" } },
      });
      await withTimeout(entered.promise, 10000, {
        timeoutError: () => new Error("Call did not enter the session queue"),
      });
      const serverRow = await host.store.database
        .selectFrom("integrationServers")
        .select("id")
        .executeTakeFirstOrThrow();
      await dispatch(host, {
        type: "plugins.access.set",
        pluginId: `app_server_${serverRow.id}`,
        access: "off",
      });
      releaseTurn.resolve();
      const refused = await withTimeout(queued, 10000, {
        timeoutError: () => new Error("Revoked queued call did not return"),
      });
      expect(JSON.stringify(refused)).toMatch(/unavailable|authority|access/iu);
      expect(await readFile(join(work, "calls"), "utf8")).toBe(beforeQueued);
      await dispatch(host, {
        type: "plugins.access.set",
        pluginId: `app_server_${serverRow.id}`,
        access: "all",
      });
    } finally {
      releaseTurn.resolve();
      turn.mockRestore();
    }
    const beforeNarrow = await readFile(join(work, "calls"), "utf8");
    expect(beforeNarrow.trimEnd().split("\n")).toEqual([
      "pair-a status call",
      "pair-a status execute",
      "pair-a pair pair",
      "pair-b pair pair",
    ]);
    const authorized = Promise.withResolvers<void>();
    const releaseAuthorization = Promise.withResolvers<void>();
    const callTool = localServer.callTool.bind(localServer);
    const admission = vi
      .spyOn(localServer, "callTool")
      .mockImplementation((tool, args, caller, signal) =>
        callTool(
          tool,
          args,
          args.mode === "queue-narrow" && caller.threadId === first.threadId
            ? {
                ...caller,
                authorize: async () => {
                  await caller.authorize!();
                  authorized.resolve();
                  await releaseAuthorization.promise;
                },
              }
            : caller,
          signal,
        ),
      );
    const narrowing = gateway.callRaw("plugin_call", {
      calls: { path: pair, input: { caller: "pair-a", mode: "queue-narrow" } },
    });
    try {
      await Promise.race([
        authorized.promise,
        narrowing.then((value) => {
          throw new Error(`Call ended before dispatch authorization: ${JSON.stringify(value)}`);
        }),
      ]);
      await host.store.updateThreadAccessMode({
        threadId: first.threadId,
        requestedBy: host.ownerId,
        accessMode: "approval-required",
      });
      releaseAuthorization.resolve();
      const refused = await narrowing;
      expect(await readFile(join(work, "calls"), "utf8")).toBe(beforeNarrow);
      expect(JSON.stringify(refused)).toMatch(/authority|unavailable/iu);
    } finally {
      releaseAuthorization.resolve();
      admission.mockRestore();
      await narrowing;
    }
    await host.store.updateThreadAccessMode({
      threadId: first.threadId,
      requestedBy: host.ownerId,
      accessMode: "full-access",
    });
    const failed = await withTimeout(
      gateway.callRaw("plugin_call", {
        calls: { path: pair, input: { caller: "pair-a", mode: "error" } },
      }),
      30_000,
      { timeoutError: () => new Error("The server's reflected error did not return") },
    );
    expect(JSON.stringify(failed)).toContain("****");
    expect(JSON.stringify(failed)).not.toMatch(/AB89|CD34/u);
    // Answers reach only the server: no Request or event keeps the code.
    const stored = await host.store.database.selectFrom("requests").selectAll().execute();
    const transcript = await host.store.database
      .selectFrom("transcriptItems")
      .selectAll()
      .execute();
    const changes = await host.store.database.selectFrom("clientChanges").selectAll().execute();
    const commands = await host.store.database.selectFrom("commands").selectAll().execute();
    const history = await host.store.database.selectFrom("threadInputs").selectAll().execute();
    expect(JSON.stringify([stored, transcript, changes, commands, history])).not.toMatch(
      /AB89|CD34|6723672367236723|-13\.75/u,
    );

    const pause = async (gate: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>) => {
      gate.resolve();
      await withTimeout(release.promise, 10000, {
        timeoutError: () => new Error("Local server change was not released"),
      });
    };
    for (const operation of ["add", "remove"] as const) {
      const gate = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const select = LocalServerService.prototype.pluginComputer;
      const runnerTurn = DeviceService.prototype.withDeviceAdmissions;
      const blocked =
        operation === "add"
          ? vi
              .spyOn(LocalServerService.prototype, "pluginComputer")
              .mockImplementationOnce(async function (this: LocalServerService, ...args) {
                await pause(gate, release);
                return select.apply(this, args);
              })
          : vi
              .spyOn(DeviceService.prototype, "withDeviceAdmissions")
              .mockImplementationOnce(async function (this: DeviceService, runners, work) {
                await pause(gate, release);
                return runnerTurn.call(this, runners, work);
              });
      const attempt = (
        operation === "add"
          ? gateway.call("local_server_add", {
              name: "later",
              computerId: computer.runnerId,
              launch: { command: "node", args: [server] },
            })
          : gateway.call("local_server_remove", { name: "tv" })
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      try {
        await withTimeout(gate.promise, 10000, {
          timeoutError: () => new Error("Local server change did not reach its wait"),
        });
        await host.store.updateThreadAccessMode({
          threadId: first.threadId,
          requestedBy: host.ownerId,
          accessMode: "approval-required",
        });
        release.resolve();
        expect(await attempt).toHaveProperty("error");
        expect(await gateway.call("local_server_list", {})).toMatchObject({
          servers: [{ name: "tv" }],
        });
      } finally {
        release.resolve();
        blocked.mockRestore();
        await attempt;
        await host.store.updateThreadAccessMode({
          threadId: first.threadId,
          requestedBy: host.ownerId,
          accessMode: "full-access",
        });
      }
    }

    // Removed: its tools are gone and its data removal reaches the Mac.
    const pendingRemoval = call(otherGateway, "pair-b", "pending-removal");
    const ending = await pendingInput(host);
    await gateway.call("local_server_remove", { name: "tv" });
    expect(await host.store.requests.get(ending.id)).toMatchObject({
      status: "cancelled",
      cancellationReason: "plugin-interrupted",
    });
    await withTimeout(pendingRemoval, 10_000, {
      timeoutError: () => new Error("Removed server's call remained pending"),
    });
    expect(await gateway.call("local_server_list", {})).toEqual({ servers: [] });
    const after = await gateway.call("plugin_search", { query: "pair" });
    expect(after.items).toEqual([]);
    expect(
      await host.store.database.selectFrom("integrationServers").select("id").execute(),
    ).toEqual([]);
    // The Mac that ran it deletes its data when it confirms; delivery is the existing removal path.
    expect(
      await host.store.database.selectFrom("runnerPluginDataRemovals").select("runnerId").execute(),
    ).toEqual([{ runnerId: computer.runnerId }]);
  }, 300_000);
});

/** The person's form answer through the same command every client sends. */
async function respond(
  host: MachineAccessHost,
  requestId: RequestId,
  content: Record<string, unknown>,
) {
  return dispatch(host, {
    type: "request.respond",
    requestId,
    expectedRevision: (await host.store.requests.revision(requestId))!,
    response: { kind: "external", value: { action: "accept", content } },
  });
}

/** A held call returns the result; one handed to its task is collected with plugin_resume. */
async function settled(
  call: Promise<Record<string, unknown>>,
  gateway: Awaited<ReturnType<typeof integrationGateway>>,
) {
  const first = await withTimeout(call, 30_000, {
    timeoutError: () => new Error("The plugin call did not return"),
  });
  if (first.status !== "pending") return first;
  return vi.waitFor(
    async () => {
      const resumed = await gateway.call("plugin_resume", { executionId: first.executionId });
      expect(resumed.status, "The answered call did not complete").toBe("completed");
      return resumed;
    },
    { timeout: 20_000 },
  );
}

async function pendingInput(host: MachineAccessHost, after?: RequestId) {
  return vi.waitFor(
    async () => {
      const rows = await host.store.database
        .selectFrom("requests")
        .select(["id", "originatingRunId as runId"])
        .where("kind", "=", "plugin.input")
        .where("status", "=", "pending")
        .execute();
      expect(rows.length, "More than one question is open on a shared session").toBeLessThan(2);
      const row = rows.find(({ id }) => id !== after);
      expect(row, "The server's question did not reach Needs you").toBeDefined();
      return row!;
    },
    { timeout: 20_000 },
  );
}

function dispatch(host: MachineAccessHost, command: Record<string, unknown>) {
  return testRpcData(
    host.origin,
    "commands.dispatch",
    { ...command, idempotencyKey: randomUUID() } as never,
    { headers: host.ownerHeaders },
  );
}

/** A TV's pairing server: each call asks for the code shown on screen and answers with it. */
async function pairingServer(work: string) {
  const require = createRequire(import.meta.url);
  const sdk = (path: string) =>
    JSON.stringify(require.resolve(`@modelcontextprotocol/sdk/${path}`));
  const path = join(work, "server.cjs");
  await writeFile(
    path,
    `
const { Server } = require(${sdk("server/index.js")});
const { StdioServerTransport } = require(${sdk("server/stdio.js")});
const { CallToolRequestSchema, ListToolsRequestSchema } = require(${sdk("types.js")});
const server = new Server({ name: "tv", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "pair", description: "Pair with the TV", inputSchema: { type: "object" } },{ name:"status",description:"Read the TV status",inputSchema:{type:"object"},annotations:{readOnlyHint:true} }] }));
let acceptedCode;
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  require("node:fs").appendFileSync(${JSON.stringify(join(work, "calls"))},
    [params.arguments?.caller, params.name, params.arguments?.mode].join(" ") + "\\n");
  if (params.name === "status") return { content: [
    { type: "text", text: "TV status" },
    { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
    { type: "resource", resource: { uri: "tv://status", text: "ready" } },
  ], structuredContent: { ready: true } };
  if (params.arguments?.mode?.startsWith("queue-")) return { content: [{ type: "text", text: "queued write ran" }] };
  if (params.arguments?.mode === "error") throw new Error("Pairing failed with " + acceptedCode);
  const properties = { code: { type: "string", title: "Pairing code", minLength: 4, maxLength: 4 }, count: { type: "integer" }, enabled: { type: "boolean" }, ratio: { type: "number" }, room: { type: "string", enum: ["Living room", "Den"] } };
  const result = await server.elicitInput({ message: "Enter the code shown on your TV", requestedSchema: { type: "object", properties, required: Object.keys(properties) } }, { timeout: 180000, maxTotalTimeout: 180000 });
  if (result.action !== "accept") return { content: [{ type: "text", text: result.action }] };
  acceptedCode = result.content.code;
  return { content: [{ type: "text", text: "paired" }], structuredContent: { digits: result.content.code.slice(2), received: result.content, [result.content.code]: "paired" } };
});
server.connect(new StdioServerTransport());
`,
  );
  return path;
}
