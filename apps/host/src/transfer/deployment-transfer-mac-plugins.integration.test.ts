import { ofNoCompany } from "@opensteer/database/test-support/company";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { sql, type Kysely } from "kysely";
import { expect, it } from "vitest";
import {
  createId,
  readOnlyTools,
  type DeploymentId,
  type DeviceId,
  type EnvironmentId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import type { HostConfig } from "@opensteer/config";
import {
  AgentConnectionStore,
  beginDeploymentAdoption,
  connectionGrantsAsHeld,
  databaseIsEmpty,
  deploymentAdoptionUnfinished,
  effectivePluginRule,
  ensureMainComputerRow,
  OpensteerStore,
  personalComputerGrant,
  PluginAgentStore,
  PluginServerStore,
  PluginStore,
  readHomeWorkInFlight,
  sealMainComputer,
  setAccessRule,
  unsealMainComputer,
  type DatabaseSchema,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { createDatabase } from "@opensteer/database/connection";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { createStoreFixture, testRunnerDescriptor } from "@opensteer/database/test-support/store";
import { sealArchive } from "@opensteer/deployment-archive";
import { AccessAsk } from "../access/access-ask.js";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import { CredentialService, loadOrCreateCredentialKey } from "../identity/credential-service.js";
import { loadOrCreateHostKeys } from "../identity/host-keys.js";
import { databaseMainComputerState } from "../main-computer/main-computer-state.js";
import { MainComputerSeal } from "../main-computer/seal.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { HostProviders, type HostProvidersOptions } from "../plugins/host-providers.js";
import { pluginAccountLimits, PluginAuthority } from "../plugins/plugin-authority.js";
import { pluginComputers } from "../plugins/plugin-computers.js";
import { localToolVersion } from "../plugins/provider-names.js";
import {
  calendarTools,
  FakeMacs,
  macPluginParts,
  stageMacPlugin,
} from "../plugins/parts/mac-app.test-support.js";
import { privateMachineHostConfig } from "../runtime/private-machine-host.test-support.js";
import { ensureArchivedHostTrees } from "./archived-trees.js";
import { adoptDeployment, exportDeployment } from "./deployment-transfer.js";
import { postgresTools } from "./postgres-tools.test-support.js";

const wholeLoopMs = 180_000;
const dataKey = randomBytes(32);

const listEventsTool = { name: "list_events", readOnly: true } as const;
const createEventTool = { name: "create_event", readOnly: false } as const;

async function emptyDatabase(): Promise<{ url: string; database: Kysely<DatabaseSchema> }> {
  const clone = await cloneTestDatabase("host");
  const { database } = await ownTestDatabaseProducer(clone.url, async () => {
    const database = ofNoCompany(
      createDatabase({
        connectionString: clone.url,
        applicationName: "opensteer-transfer-mac-plugins-test",
        maxConnections: 2,
      }),
    );
    return { database, close: () => database.destroy() };
  });
  await sql`drop schema public cascade; create schema public`.execute(database);
  expect(await databaseIsEmpty(database)).toBe(true);
  return { url: clone.url, database };
}

async function computer(
  name: string,
  databaseUrl: string,
  bin: string,
  environmentId: EnvironmentId = createId("environment"),
) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), `opensteer-mac-plug-${name}-`)));
  const base = privateMachineHostConfig(4_000, join(directory, "data"), databaseUrl);
  const config: HostConfig = {
    ...base,
    canonicalOrigin: new URL(`http://${name}.example.invalid:4310`),
    postgresBinDirectory: bin,
    personal: { ...base.personal!, environmentId, agentHome: join(directory, "agent-home") },
  };
  return { directory, config, close: () => rm(directory, { recursive: true, force: true }) };
}

async function exportSealed(
  config: HostConfig,
  path: string,
  deploymentId: DeploymentId,
  agentHome: string,
) {
  const archiveId = `arc_${randomUUID()}` as const;
  const sealing = sealArchive(dataKey, { archiveId, deploymentId }, { chunkBytes: 64 * 1024 });
  const written = pipeline(sealing, createWriteStream(path, { flags: "wx" }));
  const result = await exportDeployment(config, sealing, {
    quiesced: true,
    agentHome,
    archiveId,
  });
  await written;
  return result;
}

function sealedFile(path: string) {
  return { sealed: createReadStream(path), dataKey };
}

async function saveAccess(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  change: Parameters<typeof setAccessRule>[1]["change"],
) {
  const command = {
    type: "access.set" as const,
    change,
    idempotencyKey: `access-${randomUUID()}`,
  };
  await setAccessRule(database, command, {
    ownerUserId: owner,
    identity: {
      type: command.type,
      idempotencyKey: command.idempotencyKey,
      requestedBy: owner,
      authoritySource: { kind: "person" },
      request: command,
    },
  });
}

async function enrollMainLinuxRunner(database: Kysely<DatabaseSchema>, name: string) {
  const store = new OpensteerStore(database);
  const keys = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const id = `ren_${randomUUID()}`;
  await store.createRunnerEnrollment({
    allowedModules: personalComputerGrant,
    createdBy: null,
    expiresAt: new Date(Date.now() + 600_000),
    id,
    idempotencyKey: id,
    name,
    requestFingerprint: id,
    runnerKind: "main",
    mainEnrollmentPurpose: "initial",
    tokenHash: `sha256:${id}`,
    preparedIdentity: { runnerId, publicKeyPem },
  });
  await store.enrollRunnerConnection({
    descriptor: testRunnerDescriptor({
      environmentId,
      name,
      runnerId,
      runnerKind: "main",
    }),
    enrollmentTokenHash: `sha256:${id}`,
    publicKeyPem,
    publicKeyFingerprint: `sha256:${createHash("sha256").update(publicKeyPem).digest("base64url")}`,
  });
  const { deviceId } = await database
    .selectFrom("deviceDrivers")
    .select("deviceId")
    .where("runnerId", "=", runnerId)
    .where("role", "=", "self")
    .executeTakeFirstOrThrow();
  await database
    .updateTable("devices")
    .set({ platform: "linux" })
    .where("id", "=", deviceId)
    .execute();
  return { runnerId, environmentId, deviceId };
}

async function seedSourceMac(bin: string, label: string) {
  const fixture = await createStoreFixture();
  const task = await fixture.createRunFixture(label);
  const { database } = fixture;
  const macRunner = await database
    .selectFrom("runners")
    .select("id")
    .where("kind", "=", "main")
    .where("ownerKind", "=", "deployment")
    .executeTakeFirstOrThrow();
  const publicKeyPem = generateKeyPairSync("ed25519")
    .publicKey.export({ format: "pem", type: "spki" })
    .toString();
  await database
    .updateTable("runners")
    .set({
      allowedModules: sql`${JSON.stringify(personalComputerGrant)}::jsonb`,
      device: sql`${JSON.stringify({ app: "opensteer", platform: "macos", form: "computer" })}::jsonb`,
      publicKeyPem,
    })
    .where("id", "=", macRunner.id)
    .execute();
  const macEnv = await database
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", macRunner.id)
    .executeTakeFirstOrThrow();
  const { deviceId: macDeviceId } = await database
    .selectFrom("deviceDrivers")
    .select("deviceId")
    .where("runnerId", "=", macRunner.id)
    .where("role", "=", "self")
    .executeTakeFirstOrThrow();
  await database
    .updateTable("devices")
    .set({
      platform: "macos",
      name: "Work Mac",
      facts: sql`${JSON.stringify({
        plugins: {
          "com.opensteer.plugin.apple-calendar": { calendars: "granted" },
          "com.opensteer.plugin.apple-reminders": { reminders: "granted" },
        },
      })}::jsonb`,
    })
    .where("id", "=", macDeviceId)
    .execute();

  const source = await computer("source-mac", fixture.databaseUrl, bin, macEnv.id);
  await mkdir(source.config.dataDirectory, { recursive: true });
  await writeFile(
    join(source.config.dataDirectory, "host-instance.json"),
    `${JSON.stringify({ hostInstanceId: task.hostInstanceId, schemaVersion: 1 })}\n`,
    { mode: 0o600 },
  );
  await ensureArchivedHostTrees(source.config.dataDirectory);
  await mkdir(join(source.config.dataDirectory, "plugins", "notes"), { recursive: true });
  await writeFile(
    join(source.config.dataDirectory, "plugins", "notes", "plugin.json"),
    '{"name":"Notes","version":1}\n',
  );
  await mkdir(source.config.personal!.agentHome, { recursive: true });
  await writeFile(join(source.config.personal!.agentHome, "MEMORY.md"), "remember\n", {
    mode: 0o640,
  });
  const credentialKey = await loadOrCreateCredentialKey({
    dataDirectory: source.config.dataDirectory,
  });
  await new CredentialService({ key: credentialKey, store: fixture.store }).initialize();
  await loadOrCreateHostKeys({ dataDirectory: source.config.dataDirectory });

  const macs = new FakeMacs(calendarTools);
  const part = macPluginParts(database, macs);
  const calendar = await stageMacPlugin(database, part, {
    owner: task.userId,
    deviceId: macDeviceId,
    name: "Calendar",
    catalogId: "apple-calendar",
    bundleId: "com.opensteer.plugin.apple-calendar",
    permissions: ["calendars"],
  });
  await calendar.commit();
  const reminders = await stageMacPlugin(database, part, {
    owner: task.userId,
    deviceId: macDeviceId,
    name: "Reminders",
    catalogId: "apple-reminders",
    bundleId: "com.opensteer.plugin.apple-reminders",
    permissions: ["reminders"],
  });
  await reminders.commit();

  // Ordinary non-Mac catalog plugin.
  const plugins = new PluginStore(database);
  const notesPublishKey = `notes-${randomUUID()}`;
  const notesReserved = await plugins.reserve({
    ownerId: task.userId,
    callerKey: "catalog",
    publishKey: notesPublishKey,
    name: "Notes",
    source: { origin: "catalog", id: "notes", installed: { version: 1, digest: "b".repeat(64) } },
  });
  if (notesReserved.kind !== "reserved") throw new Error("Expected reserved notes plugin");
  await commitPersonalMutation(database, (tx) =>
    plugins.commitVersion(tx, {
      ownerId: task.userId,
      pluginId: notesReserved.pluginId,
      nextVersion: notesReserved.nextVersion,
      callerKey: "catalog",
      publishKey: notesPublishKey,
      name: "Notes",
      pageSource: null,
      sandbox: {
        deploymentId: `dep_${randomUUID()}`,
        buildId: "build_notes",
        sourceRef: "refs/heads/main",
        sourceCommit: null,
        hasPage: false,
      },
    }),
  );

  // Mac plugin rules: Ask first + refused account + allowed read-only account.
  await saveAccess(database, task.userId, {
    kind: "plugin",
    pluginId: calendar.pluginId,
    source: { kind: "device", deviceId: macDeviceId },
    rule: "ask",
    tools: { kind: "selected", names: ["list_events", "create_event"] },
  });
  await saveAccess(database, task.userId, {
    kind: "plugin",
    pluginId: calendar.pluginId,
    source: { kind: "account", accountId: "acc_refused" },
    rule: "refuse",
  });
  await saveAccess(database, task.userId, {
    kind: "plugin",
    pluginId: calendar.pluginId,
    source: { kind: "account", accountId: "acc_work" },
    rule: "allow",
    tools: readOnlyTools,
  });
  await saveAccess(database, task.userId, {
    kind: "plugin",
    pluginId: notesReserved.pluginId,
    source: { kind: "account", accountId: "acc_notes_refused" },
    rule: "refuse",
  });

  // iPhone with distinct device rules.
  const iphoneDeviceId = createId("device");
  const now = new Date();
  await database
    .insertInto("devices")
    .values({
      id: iphoneDeviceId,
      deploymentId: task.deploymentId,
      ownerKind: "user",
      ownerUserId: task.userId,
      kind: "phone",
      platform: "ios",
      name: "Owner iPhone",
      accessPolicy: sql`${JSON.stringify({
        use: true,
        agents: false,
        commands: false,
        forwarding: false,
        browser: false,
        files: "refuse",
        shares: [],
        apps: [],
        rules: { preset: "ask", kept: { browser: false, runTasks: false, forwarding: false } },
      })}::jsonb`,
      facts: sql`'{}'::jsonb`,
      createdAt: now,
      updatedAt: now,
    })
    .execute();
  await saveAccess(database, task.userId, {
    kind: "calendar",
    deviceId: iphoneDeviceId,
    rule: "allow",
    tools: { kind: "selected", names: ["list_events"] },
  });
  await saveAccess(database, task.userId, {
    kind: "photos",
    deviceId: iphoneDeviceId,
    rule: "refuse",
  });

  // Narrowed connected agent: read-only list_events on Calendar + full read on Reminders.
  const connections = new AgentConnectionStore(database);
  const connection = await connections.create({
    userId: task.userId,
    label: "Narrowed Agent",
    clientName: "Narrowed Agent",
    accessMode: "approval-required",
    resource: "http://localhost/mcp",
    expiresAt: new Date(Date.now() + 600_000),
    grant: {
      scope: "selected",
      tasks: false,
      resources: [
        {
          kind: "plugin",
          target: { kind: "installed", pluginId: calendar.pluginId, deviceId: macDeviceId },
          access: "read",
          tools: ["list_events"],
        },
        {
          kind: "plugin",
          target: { kind: "installed", pluginId: reminders.pluginId, deviceId: macDeviceId },
          access: "read",
          tools: ["list_events"],
        },
      ],
    },
  });
  await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });

  return {
    fixture,
    database,
    task,
    source,
    macRunnerId: macRunner.id,
    macEnvironmentId: macEnv.id,
    macDeviceId,
    iphoneDeviceId,
    calendarPluginId: calendar.pluginId,
    remindersPluginId: reminders.pluginId,
    notesPluginId: notesReserved.pluginId,
    connectionId: connection.id,
    macs,
    part,
  };
}

/** ServerPart + HostProviders + AccessAsk wired against a real adopted database and FakeMacs. */
function hostPluginStack(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  macs: FakeMacs,
  macRunnerId: RunnerId,
  macDeviceId: DeviceId,
) {
  const part = macPluginParts(database, macs);
  const store = new OpensteerStore(database);
  const plugins = new PluginStore(database);
  const serverStore = new PluginServerStore(database);
  const settings = new PluginAgentStore(database);
  const authority = new PluginAuthority({ store, settings, owner: async () => owner });
  // Match production availability: throws DeviceAccessRefusal("device-offline") when the Mac stream is absent.
  const baseAvailability = part.availability.bind(part);
  part.availability = async (runnerId, kind, allowed, awake) => {
    await baseAvailability(runnerId, kind, allowed, awake);
    if (runnerId === macRunnerId && !macs.computer.mcpServerFence(runnerId))
      throw new DeviceAccessRefusal("device-offline", macDeviceId, "plugins", "Work Mac", false);
  };
  let activeCaller: AgentCaller | undefined;
  const providers = new HostProviders({
    devices: {
      features: async () => [],
      callFeature: async () => {
        throw new Error("unused");
      },
      deviceLink: () => undefined,
    },
    servers: part,
    serverStore,
    plugins,
    authority: {
      caller: () => activeCaller,
      direct: () => ({ operation: { bindingId: "mcn_direct" } }),
      authorize: async () => ({ allowed: true }),
    },
  } as unknown as HostProvidersOptions);
  const accessAsk = new AccessAsk(database, () => {
    throw new Error("no ask request expected");
  });
  return {
    part,
    plugins,
    serverStore,
    settings,
    authority,
    providers,
    accessAsk,
    setCaller: (caller: AgentCaller) => {
      activeCaller = caller;
    },
  };
}

it(
  "transfers a Mac plugin, its rules, narrowed agent, online/offline calls, automations, ordinary plugin, iPhone rules, and remove/re-add across Mac -> Cloud -> Mac without duplicates, and cancelled/unfinished changes lose nothing",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-mac-transfer-")));
    const closers: (() => Promise<void>)[] = [];
    try {
      const bin = await postgresTools(scratch);
      const seeded = await seedSourceMac(bin, "mac-transfer-roundtrip");
      closers.push(() => seeded.part.close(), seeded.source.close);

      // --- Unfinished / cancelled change loses nothing ---
      await ensureMainComputerRow(seeded.database);
      const cancelledTransferId = `dtr_${randomUUID()}`;
      await sealMainComputer(seeded.database, {
        transferId: cancelledTransferId,
        at: new Date(),
      });
      expect(await unsealMainComputer(seeded.database, cancelledTransferId)).toBe(true);
      expect(
        await new PluginStore(seeded.database).get(seeded.task.userId, seeded.calendarPluginId),
      ).toBeTruthy();

      const unfinishedDb = await emptyDatabase();
      await beginDeploymentAdoption(unfinishedDb.database, `arc_${randomUUID()}`);
      expect(await deploymentAdoptionUnfinished(unfinishedDb.database)).toBe(true);

      // --- Direction 1: Mac -> Cloud Computer (Linux) ---
      const toCloudArchive = join(scratch, "mac-to-cloud.osarchive");
      await exportSealed(
        seeded.source.config,
        toCloudArchive,
        seeded.task.deploymentId,
        seeded.source.config.personal!.agentHome,
      );
      const cloudDb = await emptyDatabase();
      const cloudHost = await computer("cloud", cloudDb.url, bin);
      closers.push(cloudHost.close);
      const toCloud = await adoptDeployment(cloudHost.config, sealedFile(toCloudArchive), {});
      expect(toCloud.adoption.formerMainRunnerIds).toEqual([seeded.macRunnerId]);
      expect(toCloud.adoption.promotedRunnerId).toBeNull();
      const cloudRunner = await enrollMainLinuxRunner(cloudDb.database, "Cloud Computer");

      // PluginUpdater / pluginComputers sees ONLY the Mac with both catalog plugins already installed (never Cloud).
      expect(await pluginComputers(cloudDb.database, seeded.task.userId, ["macos"])).toEqual([
        {
          deviceId: seeded.macDeviceId,
          runnerId: seeded.macRunnerId,
          name: "Work Mac",
          had: expect.arrayContaining(["apple-calendar", "apple-reminders"]),
        },
      ]);
      expect(
        await cloudDb.database
          .selectFrom("pluginServers")
          .select("installationId")
          .where("computerId", "=", cloudRunner.runnerId)
          .execute(),
      ).toEqual([]);

      // Ordinary plugin files + rules arrived on Cloud Computer.
      expect(
        await readFile(
          join(cloudHost.config.dataDirectory, "plugins", "notes", "plugin.json"),
          "utf8",
        ),
      ).toBe('{"name":"Notes","version":1}\n');
      const cloudSettings = await new PluginAgentStore(cloudDb.database).settings(
        seeded.task.userId,
      );
      const cloudNotesSettings = cloudSettings.find(
        (row) => row.pluginId === seeded.notesPluginId,
      )!;
      expect(effectivePluginRule(cloudNotesSettings, "acc_notes_refused").decision).toBe("refuse");

      // Refused account on Mac plugin stays refused and excluded from pluginAccountLimits.
      const cloudCalSettings = cloudSettings.find(
        (row) => row.pluginId === seeded.calendarPluginId,
      )!;
      expect(effectivePluginRule(cloudCalSettings, "acc_refused").decision).toBe("refuse");
      expect(effectivePluginRule(cloudCalSettings, "acc_work")).toEqual({
        decision: "allow",
        tools: readOnlyTools,
      });
      const limits = pluginAccountLimits(
        cloudSettings.map((row) =>
          row.pluginId === seeded.calendarPluginId
            ? { ...row, linkedAccounts: ["acc_refused", "acc_work"] }
            : row,
        ),
      );
      expect(limits.accountAccess?.[seeded.calendarPluginId]).toEqual([
        { accountId: "acc_work", access: "read" },
      ]);

      // Build HostProviders + FakeMacs + AccessAsk on Cloud Computer.
      const cloudMacs = new FakeMacs(calendarTools);
      const stack = hostPluginStack(
        cloudDb.database,
        seeded.task.userId,
        cloudMacs,
        seeded.macRunnerId,
        seeded.macDeviceId,
      );
      closers.push(() => stack.part.close());

      const { grant: storedGrant, grantRevision: storedGrantRevision } = await cloudDb.database
        .selectFrom("agentConnections")
        .select(["grant", "grantRevision"])
        .where("id", "=", seeded.connectionId)
        .executeTakeFirstOrThrow();
      const [heldGrant] = await connectionGrantsAsHeld(cloudDb.database, seeded.task.userId, [
        storedGrant,
      ]);
      const narrowedCaller: AgentCaller = {
        kind: "connection",
        userId: seeded.task.userId,
        key: `connection:${seeded.connectionId}`,
        connectionId: seeded.connectionId,
        accessMode: "approval-required",
        grant: heldGrant!,
        grantRevision: storedGrantRevision,
      };
      stack.setCaller(narrowedCaller);
      const ctx = {
        caller: narrowedCaller.key,
        mode: "automatic" as const,
        owner: seeded.task.userId,
      };

      // While Mac is away (offline): tools list is narrowed to list_events only and clearly reports offline.
      const offlineProviders = await stack.providers.providers(ctx);
      const offlineCal = offlineProviders.find(
        (p) => p.place === `${seeded.calendarPluginId}:${seeded.macRunnerId}`,
      )!;
      expect(offlineCal.tools.map((t) => t.name)).toEqual(["list_events"]);
      expect(offlineCal.blocked).toMatchObject({
        code: "computer_offline",
        message: "Work Mac is offline.",
      });
      const offlineCall = await stack.providers.providerCall(
        {
          ...ctx,
          execution: "exec-offline",
          plugin: offlineCal.id,
          tool: "list_events",
          version: localToolVersion(offlineCal, offlineCal.tools[0]!),
          input: {},
        },
        AbortSignal.timeout(5_000),
        async () => ({ action: "decline" }),
      );
      expect(offlineCall).toMatchObject({
        kind: "blocked",
        blocked: { code: "computer_offline", message: "Work Mac is offline." },
      });
      expect(cloudMacs.calls).toEqual([]);

      // When Mac connects: narrowed agent's list_events works on the Mac; create_event stays excluded.
      cloudMacs.connect(seeded.macRunnerId);
      const onlineProviders = await stack.providers.providers(ctx);
      const onlineCal = onlineProviders.find(
        (p) => p.place === `${seeded.calendarPluginId}:${seeded.macRunnerId}`,
      )!;
      expect(onlineCal.blocked).toBeUndefined();
      expect(onlineCal.tools.map((t) => t.name)).toEqual(["list_events"]);
      const onlineCall = await stack.providers.providerCall(
        {
          ...ctx,
          execution: "exec-online",
          plugin: onlineCal.id,
          tool: "list_events",
          version: localToolVersion(onlineCal, onlineCal.tools[0]!),
          input: {},
        },
        AbortSignal.timeout(5_000),
        async () => ({ action: "decline" }),
      );
      expect(onlineCall).toEqual({ kind: "value", value: "list_events" });
      expect(cloudMacs.calls.map((c) => c.name)).toEqual(["list_events"]);
      expect(cloudMacs.opened).toMatchObject([{ runnerId: seeded.macRunnerId }]);

      // Close idle session cleanly before exporting back to Mac.
      const calGen = (await stack.part.generation(seeded.task.userId, seeded.calendarPluginId))!;
      await stack.part.mcp.rest(calGen);

      // Automation (program caller) on "ask first" tool gets a plain nobodyToAsk refusal.
      const programCaller = {
        kind: "program",
        userId: seeded.task.userId,
        key: `program:${seeded.task.threadId}`,
        accessMode: "full-access",
        anchor: { id: seeded.task.threadId },
        program: { kind: "trigger" },
      } as unknown as AgentCaller;
      const programDecision = await stack.accessAsk.decision(
        programCaller,
        {
          kind: "plugin",
          pluginId: seeded.calendarPluginId,
          source: { kind: "device", deviceId: seeded.macDeviceId },
        },
        createEventTool,
      );
      expect(programDecision).toMatchObject({
        answer: "refuse",
        because: "rule",
        blocked: {
          code: "access_denied",
          message: expect.stringMatching(/asks the person first.*nobody is there to ask/i),
        },
      });
      // Human-backed caller on the same tool still gets "ask" (not widened to "allow").
      const agentAskDecision = await stack.accessAsk.decision(
        narrowedCaller,
        {
          kind: "plugin",
          pluginId: seeded.calendarPluginId,
          source: { kind: "device", deviceId: seeded.macDeviceId },
        },
        listEventsTool,
      );
      expect(agentAskDecision).toMatchObject({ answer: "ask" });
      // Narrowed agent asking for create_event is refused (outside granted tools).
      const agentWriteDecision = await stack.accessAsk.decision(
        narrowedCaller,
        {
          kind: "plugin",
          pluginId: seeded.calendarPluginId,
          source: { kind: "device", deviceId: seeded.macDeviceId },
        },
        createEventTool,
      );
      expect(agentWriteDecision).toMatchObject({ answer: "refuse" });

      // Removing and adding a Mac plugin back works while Main is on Cloud Computer.
      await stack.part.uninstall({
        owner: seeded.task.userId,
        pluginId: seeded.remindersPluginId,
        deviceId: seeded.macDeviceId,
        command: {
          type: "plugins.server.uninstall",
          pluginId: seeded.remindersPluginId,
          deviceId: seeded.macDeviceId,
          idempotencyKey: "uninstall-reminders",
        },
      });
      expect(cloudMacs.removals).toContainEqual({
        runnerId: seeded.macRunnerId,
        dataKey: "com.opensteer.plugin.apple-reminders",
      });
      await stack.part.onDataRemoved(seeded.macRunnerId, "com.opensteer.plugin.apple-reminders");
      await stack.part.install({
        owner: seeded.task.userId,
        pluginId: seeded.remindersPluginId,
        deviceId: seeded.macDeviceId,
        command: {
          type: "plugins.server.install",
          pluginId: seeded.remindersPluginId,
          deviceId: seeded.macDeviceId,
          idempotencyKey: "reinstall-reminders",
        },
      });
      const reinstalledReminders = await stack.serverStore.forComputer(
        seeded.task.userId,
        seeded.remindersPluginId,
        seeded.macRunnerId,
      );
      expect(reinstalledReminders).toMatchObject({
        computerId: seeded.macRunnerId,
        retired: false,
      });

      // iPhone device settings stayed untouched on Cloud Computer.
      expect(
        await cloudDb.database
          .selectFrom("deviceRules")
          .select(["thing", "rule", "tools"])
          .where("deviceId", "=", seeded.iphoneDeviceId)
          .orderBy("thing")
          .execute(),
      ).toEqual([
        { thing: "calendar", rule: "allow", tools: ["list_events"] },
        { thing: "photos", rule: "refuse", tools: null },
      ]);

      // --- Direction 2: Move Main back Cloud Computer -> the same Mac ---
      const backToMacArchive = join(scratch, "cloud-to-mac.osarchive");
      await exportSealed(
        cloudHost.config,
        backToMacArchive,
        seeded.task.deploymentId,
        cloudHost.config.personal!.agentHome,
      );
      const backDb = await emptyDatabase();
      const backHost = await computer("back-mac", backDb.url, bin, seeded.macEnvironmentId);
      closers.push(backHost.close);
      const back = await adoptDeployment(backHost.config, sealedFile(backToMacArchive), {
        promoteRunnerId: seeded.macRunnerId,
      });
      expect(back.adoption.promotedRunnerId).toBe(seeded.macRunnerId);
      expect(back.adoption.formerMainRunnerIds).toEqual([cloudRunner.runnerId]);

      // Zero duplicate copies of Calendar, Mac device, or iPhone.
      expect(
        await backDb.database
          .selectFrom("pluginServers")
          .select(["installationId", "computerId", "accessRule", "accessTools", "retired"])
          .where("pluginId", "=", seeded.calendarPluginId)
          .execute(),
      ).toEqual([
        {
          installationId: seeded.calendarPluginId,
          computerId: seeded.macRunnerId,
          accessRule: "ask",
          accessTools: ["list_events", "create_event"],
          retired: false,
        },
      ]);
      // Calendar kept its macOS permission fact across the round-trip; Reminders' old fact was
      // cleared when it was uninstalled on Cloud Computer.
      expect(
        await backDb.database
          .selectFrom("devices")
          .select(["id", "kind", "facts"])
          .where("platform", "=", "macos")
          .where("removedAt", "is", null)
          .execute(),
      ).toEqual([
        {
          id: seeded.macDeviceId,
          kind: "home",
          facts: {
            plugins: {
              "com.opensteer.plugin.apple-calendar": { calendars: "granted" },
            },
          },
        },
      ]);
      expect(
        await backDb.database
          .selectFrom("deviceRules")
          .select(["thing", "rule", "tools"])
          .where("deviceId", "=", seeded.iphoneDeviceId)
          .orderBy("thing")
          .execute(),
      ).toEqual([
        { thing: "calendar", rule: "allow", tools: ["list_events"] },
        { thing: "photos", rule: "refuse", tools: null },
      ]);
      // Refused account & narrowed agent grant still exact back on Mac.
      const backCalSettings = (
        await new PluginAgentStore(backDb.database).settings(
          seeded.task.userId,
          seeded.calendarPluginId,
        )
      )[0]!;
      expect(effectivePluginRule(backCalSettings, "acc_refused").decision).toBe("refuse");
      // Calendar's narrowed grant stayed exact across the round-trip; Reminders' old grant was
      // revoked when Reminders was uninstalled on Cloud Computer and did not come back on reinstall.
      expect(
        await backDb.database
          .selectFrom("agentConnections")
          .select("grant")
          .where("id", "=", seeded.connectionId)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        grant: {
          scope: "selected",
          tasks: false,
          resources: [
            {
              kind: "plugin",
              target: {
                kind: "installed",
                pluginId: seeded.calendarPluginId,
                deviceId: seeded.macDeviceId,
              },
              access: "read",
              tools: ["list_events"],
            },
          ],
        },
      });
    } finally {
      for (const close of closers) await close().catch(() => undefined);
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);

// The seal ends the app sessions a Home has open, so the next one waits for no Mac to say so.
it(
  "removes a Mac plugin whose app was open when Opensteer moved, with the Mac offline since",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-mac-hole-r1-")));
    const closers: (() => Promise<void>)[] = [];
    try {
      const bin = await postgresTools(scratch);
      const seeded = await seedSourceMac(bin, "mac-hole-r1");
      closers.push(() => seeded.part.close(), seeded.source.close);

      // Open a live app session on the Mac and leave it open (idle window) at export time.
      seeded.macs.connect(seeded.macRunnerId);
      const gen = (await seeded.part.generation(seeded.task.userId, seeded.calendarPluginId))!;
      await seeded.part.mcp.call({
        server: gen,
        name: "list_events",
        arguments: {},
        subject: { kind: "person" },
        authorize: async () => {},
        effect: "read",
      });
      expect(
        await seeded.database
          .selectFrom("pluginServerAttempts")
          .select(["id", "terminalEvidenceAt"])
          .where("resourceId", "=", seeded.calendarPluginId)
          .execute(),
      ).toMatchObject([{ terminalEvidenceAt: null }]);

      await ensureMainComputerRow(seeded.database);
      await new MainComputerSeal({
        state: databaseMainComputerState(seeded.database),
        inFlight: () => readHomeWorkInFlight(seeded.database),
        stopRun: async () => {},
        settle: async () => {},
        endAppSessions: () => seeded.part.mcp.restApps(),
        wakeWork: () => {},
      }).seal(`dtr_${randomUUID()}`);
      expect(seeded.macs.openSessions).toBe(0);

      const archive = join(scratch, "open-attempt.osarchive");
      await exportSealed(
        seeded.source.config,
        archive,
        seeded.task.deploymentId,
        seeded.source.config.personal!.agentHome,
      );
      const cloudDb = await emptyDatabase();
      const cloudHost = await computer("cloud-r1", cloudDb.url, bin);
      closers.push(cloudHost.close);
      await adoptDeployment(cloudHost.config, sealedFile(archive), {});

      const cloudPart = macPluginParts(cloudDb.database, new FakeMacs(calendarTools));
      closers.push(() => cloudPart.close());
      await cloudPart.remove({
        owner: seeded.task.userId,
        pluginId: seeded.calendarPluginId,
        command: {
          type: "plugins.remove",
          pluginId: seeded.calendarPluginId,
          idempotencyKey: "remove-offline",
        },
      });
    } finally {
      for (const close of closers) await close().catch(() => undefined);
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);
