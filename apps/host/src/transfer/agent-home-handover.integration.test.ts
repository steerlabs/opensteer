import { ofNoCompany } from "@opensteer/database/test-support/company";
import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { parseHostConfig, parseRunnerConfig, type HostConfig } from "@opensteer/config";
import {
  managedWorkspaceCheckPath,
  managedWorkspaceEnrollmentPath,
  managedWorkspaceWakePath,
  WorkspacePermitCheckSchema,
  CloudComputerIdSchema,
} from "@opensteer/control-plane-protocol";
import {
  hostLeasePath,
  HostLeaseRequestSchema,
  transferCopyDownloadPath,
  type TransferCopyName,
} from "@opensteer/control-plane-protocol/main-computer";
import { createId, ModelIdSchema, ModelProviderIdSchema } from "@opensteer/core";
import { createDatabase, findPersonalSettings } from "@opensteer/database";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import {
  agentHomeArrival,
  agentHomePlace,
  arriveAgentHome,
  unpackArchive,
  type ArchiveTreeRoot,
} from "@opensteer/deployment-archive";
import {
  HostTransferCompleteRequestSchema,
  hostTransferCompletePath,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import { transferCopySecrets } from "@opensteer/control-plane-protocol/transfer-copy-secrets";
import { HarnessRegistry } from "@opensteer/harness";
import { RunnerBootIdSchema } from "@opensteer/protocol";
import { createHostTransport } from "@opensteer/runner-client";
import {
  AgentHomeManager,
  AttachmentCache,
  ExecutionContainment,
  FileRunnerIdentityStore,
  loadAgentSkillBundle,
  providerContinuationIdentityProjector,
  receiveAgentHomeMain,
  ReconnectingHostConnection,
  RunnerRuntime,
} from "@opensteer/runner";
import { recordingDriver } from "../agents/recording-runner.test-support.js";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { loadOrCreateHostKeys } from "../identity/host-keys.js";
import type { MainComputerChangePorts } from "../main-computer/main-computer-change.js";
import {
  newTransferArchiveSecrets,
  transferArchiveFile,
} from "../main-computer/transfer-archive.js";
import {
  claimPrivateMachineOwner,
  privateMachineHostConfig,
} from "../runtime/private-machine-host.test-support.js";
import { createHostRuntime, type PersonalHostRuntime } from "../runtime/runtime.js";
import type { HostServerDependencies } from "../server.js";
import { agentHomeHandoverDirectory } from "./agent-home-handover.js";
import { receiveCopies, receiveHostCopy } from "./arrived-copies.js";
import { postgresTools } from "./postgres-tools.test-support.js";
import { adoptDeployment } from "./deployment-transfer.js";

const captured = vi.hoisted(() => ({
  servers: [] as unknown[],
  change: undefined as MainComputerChangePorts | undefined,
}));
vi.mock("../main-computer/main-computer-change.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../main-computer/main-computer-change.js")>();
  return {
    ...original,
    MainComputerChange: class extends original.MainComputerChange {
      constructor(ports: MainComputerChangePorts) {
        super(ports);
        captured.change = ports;
      }
    },
  };
});
vi.mock("../server.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../server.js")>();
  return {
    ...original,
    createHostServer: (async (...args: Parameters<typeof original.createHostServer>) => {
      captured.servers.push(args[0]);
      return original.createHostServer(...args);
    }) as typeof original.createHostServer,
  };
});

const home = "https://cc-home.example.test";
const accountOrigin = "https://accounts.example.test";
const cloudComputerId = "cc_0192f4a1-1111-4000-8000-000000000001";
const subject = "acct_0192f4a1-2222-4000-8000-000000000002";
const generation = 3;
const setupCode = randomBytes(32).toString("base64url");
const hostCredential = `osc_${randomBytes(32).toString("base64url")}`;
const linkGeneration = randomBytes(32).toString("base64url");
function managedLinuxConfig(
  databaseUrl: string,
  directory: string,
  port: number,
  environmentId: string,
  bin: string,
  agentHome = join(directory, "linux", "workspace"),
): HostConfig {
  return parseHostConfig({
    OPENSTEER_MODE: "development",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_DATABASE_URL: databaseUrl,
    OPENSTEER_AUTH_SECRET: "agent-home-handover-auth-secret".padEnd(48, "s"),
    OPENSTEER_HOST_DATA_DIR: join(directory, "host"),
    OPENSTEER_PORT: String(port),
    OPENSTEER_BIND_ADDRESS: "127.0.0.1",
    OPENSTEER_CANONICAL_ORIGIN: home,
    OPENSTEER_HOSTING_ENVIRONMENT_ID: environmentId,
    // The path the Linux computer keeps Agent home at; never a folder of the Host's own.
    OPENSTEER_AGENT_HOME: agentHome,
    OPENSTEER_NATIVE_FS_HELPER: resolve("apps/runner/native-fs-helper/opensteer-native-fs"),
    OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: setupCode,
    OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
    OPENSTEER_MANAGED_HOME_PERSONAL_LINUX: "true",
    OPENSTEER_SIGNUP_POLICY: "closed",
    OPENSTEER_MANAGED_HOME_ID: cloudComputerId,
    OPENSTEER_MANAGED_HOME_GENERATION: String(generation),
    OPENSTEER_MANAGED_HOME_ACCOUNT_ORIGIN: accountOrigin,
    OPENSTEER_PORTAL_ORIGIN: "https://portal.example.test",
    OPENSTEER_MANAGED_HOME_OIDC_CLIENT_ID: "occ_0192f4a1-1111-4000-8000-000000000001",
    OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET: `ocs_${randomBytes(32).toString("base64url")}`,
    OPENSTEER_POSTGRES_BIN_DIR: bin,
  });
}

async function emptyDatabase(url: string) {
  const empty = ofNoCompany(
    createDatabase({
      connectionString: url,
      applicationName: "opensteer-agent-home-destination",
      maxConnections: 1,
    }),
  );
  try {
    await sql`drop schema public cascade; create schema public`.execute(empty);
  } finally {
    await empty.destroy();
  }
}

it(
  "moves Agent home from a Mac to personal Linux, back, and there again",
  () => moveThereBackAndAgain(false),
  180_000,
);

it(
  "does so with the files ahead, while everybody works",
  () => moveThereBackAndAgain(true),
  180_000,
);

/** With `filesFirst`, both Macs have Agent home on another disk, and a link where it would be. */
async function moveThereBackAndAgain(filesFirst: boolean) {
  const original = await cloneTestDatabase("host");
  const database = await cloneTestDatabase("host");
  let destination: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-home-handover-")));
  const port = await freePort();
  const environmentId = createId("environment");
  const bin = await postgresTools(root);
  const config = managedLinuxConfig(database.url, root, port, environmentId, bin);
  const linuxHome = config.personal!.agentHome;
  const runnerDataDir = join(root, "linux", "runner-data");
  const runnerId = createId("runner");
  const permit = { requestId: crypto.randomUUID(), proof: randomBytes(32).toString("base64url") };
  const id = CloudComputerIdSchema.parse(cloudComputerId);
  const wake = vi.fn(async () => new Response(null, { status: 409 }));
  const moves = new Map<
    string,
    { fromEpoch: number; completionToken: string; credential: string }
  >();
  const completed: string[] = [];
  const account: typeof globalThis.fetch = async (url, init) => {
    for (const [transferId, move] of moves) {
      if (String(url) !== accountOrigin + hostTransferCompletePath(transferId)) continue;
      const claim = HostTransferCompleteRequestSchema.parse(JSON.parse(String(init?.body)));
      if (
        claim.completionToken !== move.completionToken ||
        claim.proof.document.fromEpoch !== move.fromEpoch ||
        claim.proof.document.transferId !== transferId
      )
        return new Response(null, { status: 403 });
      completed.push(claim.mainComputer.kind);
      return Response.json({ deploymentCredential: move.credential, epoch: move.fromEpoch + 1 });
    }
    if (String(url) === accountOrigin + hostLeasePath && init?.method === "POST") {
      const lease = HostLeaseRequestSchema.parse(JSON.parse(String(init.body)));
      return Response.json({
        status: "current",
        epoch: lease.epoch,
        leaseGeneration: lease.leaseGeneration ?? 1,
        leaseSeconds: 3600,
        transfer: null,
      });
    }
    if (String(url) === accountOrigin + managedWorkspaceCheckPath(id)) {
      const check = WorkspacePermitCheckSchema.parse(JSON.parse(String(init?.body)));
      if (check.permit.requestId !== permit.requestId || check.permit.proof !== permit.proof)
        return new Response(null, { status: 403 });
      return Response.json({ subject, requestId: permit.requestId, personalLinux: true });
    }
    if (String(url) === accountOrigin + managedWorkspaceWakePath(id)) return wake();
    return new Response(null, { status: 404 });
  };
  const onAnotherDisk = async (agentHome: string) => {
    if (!filesFirst) return agentHome;
    const elsewhere = join(root, "disk", randomUUID(), "Opensteer");
    await mkdir(elsewhere, { recursive: true });
    await mkdir(dirname(agentHome), { recursive: true });
    await symlink(elsewhere, agentHome);
    return elsewhere;
  };
  const hosts: { runtime: PersonalHostRuntime; close: () => Promise<void> }[] = [];
  const startHost = async (settings = config) => {
    captured.servers.length = 0;
    const owned = await ownTestDatabaseProducer(settings.databaseUrl, async () => {
      const runtime = await createHostRuntime(settings, {
        personalAccountGrantFetch: account,
        accountControlFetch: account,
        accountDirectoryFetch: account,
      });
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      let closing: Promise<void> | undefined;
      return { runtime, close: () => (closing ??= runtime.close()) };
    });
    hosts.push(owned);
    await owned.runtime.app.listen({ host: "127.0.0.1", port });
    return { host: owned.runtime, close: owned.close };
  };

  // The Linux computer's Runner, as a real Runner process would run it.
  const runners: { stop: () => Promise<void> }[] = [];
  const startRunner = async (
    enrollmentToken?: string,
    computer?: { config: HostConfig; data: string; id: typeof runnerId },
  ) => {
    const machine = computer?.config ?? config;
    const mainId = computer?.id ?? runnerId;
    const data = computer?.data ?? runnerDataDir;
    const mainEnvironment = machine.personal!.environmentId;
    const runnerConfig = parseRunnerConfig({
      OPENSTEER_MODE: "development",
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_URL: `http://127.0.0.1:${port}`,
      OPENSTEER_ENVIRONMENT_ID: mainEnvironment,
      OPENSTEER_RUNNER_ID: mainId,
      OPENSTEER_RUNNER_DATA_DIR: data,
      OPENSTEER_RUNNER_MODULES: "agents",
      ...(enrollmentToken ? { OPENSTEER_RUNNER_ENROLLMENT_TOKEN: enrollmentToken } : {}),
    });
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const keys = await loadOrCreateHostKeys({ dataDirectory: machine.dataDirectory });
    const containment = new ExecutionContainment({ bootId, dataDirectory: data });
    const earlierBoots = await containment.reapEarlierBoots();
    const helperBinary = resolve("apps/runner/native-fs-helper/opensteer-native-fs-test");
    const hostTransport = createHostTransport({
      hostOrigin: new URL(`http://127.0.0.1:${port}`),
      mode: "development",
    });
    const harnesses = new HarnessRegistry();
    harnesses.registerDriver(recordingDriver([]));
    const runtime = new RunnerRuntime({
      agentHome: new AgentHomeManager(mainId, data),
      agentSkills: await loadAgentSkillBundle(resolve("apps/runner/agent-skills")),
      attachmentCache: new AttachmentCache({
        root: join(data, "attachments"),
        hostTransport,
      }),
      bootId,
      browserHarnessExecutable: resolve("apps/runner/browser-harness/browser-harness.mjs"),
      containment,
      dataDirectory: data,
      deploymentShape: { kind: "personal" },
      environmentId: mainEnvironment,
      harnesses,
      hostTransport,
      maxConcurrentTriggerPrograms: 1,
      mode: "development",
      nativeFsHelperBinary: helperBinary,
      nodeExecutable: process.execPath,
      privateStateDirectory: join(data, "private", "harness-state"),
      projectContinuationIdentity: providerContinuationIdentityProjector(keys.privateKey),
    });
    const identityStore = new FileRunnerIdentityStore({
      dataDirectory: data,
      environmentId: mainEnvironment,
      runnerId: mainId,
    });
    const connection = new ReconnectingHostConnection({
      agents: {
        earlierBootsContained: earlierBoots === "proven",
        runFileOptions: { dataDirectory: data, helperBinary },
        runtime,
      },
      bootId,
      config: runnerConfig,
      hostTransport,
      identity: await identityStore.loadOrCreate(),
      identityStore,
      logger: { error: () => undefined, info: () => undefined },
      runtimeVersion: "integration-agent-home-handover",
    });
    const stop = new AbortController();
    const task = connection.run(stop.signal);
    const handle = {
      stop: async () => {
        stop.abort(new Error("stopped"));
        await withTimeout(task, 10_000, {
          timeoutError: () => new Error("Runner did not stop in time"),
        }).catch(() => undefined);
        await runtime.close().catch(() => undefined);
      },
    };
    runners.push(handle);
    return handle;
  };

  const localToken = async (host: PersonalHostRuntime, local: HostConfig) => {
    const boot = await host.app.inject({
      method: "GET",
      url: "/v1/local-bootstrap",
      headers: { authorization: `Bearer ${local.identity.localOwnerClaimToken}` },
    });
    expect(boot.statusCode).toBe(200);
    const token = boot.json<{ runnerEnrollmentToken: string }>().runnerEnrollmentToken;
    expect(token).toBeTruthy();
    return token;
  };
  const seal = async (source: HostConfig, fromEpoch: number) => {
    const transferId = `dtr_${randomUUID()}`;
    const completionToken = `otc_${randomBytes(32).toString("base64url")}`;
    const { dataKey, archiveId } = newTransferArchiveSecrets();
    const key = Buffer.from(dataKey, "base64");
    const change = captured.change!;
    await change.seal.seal(transferId);
    await change.archive.write({ transferId, archiveId, dataKey: key });
    moves.set(transferId, {
      fromEpoch,
      completionToken,
      credential: `osc_${randomBytes(32).toString("base64url")}`,
    });
    return async (target: HostConfig) => {
      await emptyDatabase(target.databaseUrl);
      return adoptDeployment(
        target,
        {
          sealed: createReadStream(transferArchiveFile(source.dataDirectory, transferId)),
          dataKey: key,
        },
        { completion: { transferId, completionToken, fromEpoch } },
      );
    };
  };
  let bringAgentHomeAgain = async (): Promise<number> => 0;
  /** The same, with the files brought over before anything stops. */
  const sealAfterCopies = async (source: HostConfig, fromEpoch: number, mac?: string) => {
    const { state } = captured.change!;
    const transferId = `dtr_${randomUUID()}`;
    const { dataKey, archiveId, downloadToken } = newTransferArchiveSecrets();
    const offer = {
      transferId,
      archiveId,
      dataKey,
      downloadToken,
      target: mac
        ? { kind: "device", deviceId: "studio-mac", name: "Studio Mac" }
        : { kind: "cloud-computer", computerId: cloudComputerId },
    };
    const written = join(source.personal!.agentHome, "AGENTS.md");
    const last = await readFile(written, "utf8");
    await writeFile(written, "not yet\n");
    const before = hosts.at(-1)!.runtime.store.database;
    // Rows of a table nothing else here writes.
    await sql`insert into auth_rate_limits (id, key, count, last_request)
      values ('changed', 'before', 0, 0), (${`${transferId} removed`}, ${transferId}, 0, 0)
      on conflict (id) do nothing`.execute(before);
    await state.writeChange({ ...offer, step: "copying" });
    const deployment = await hosts
      .at(-1)!
      .runtime.store.database.selectFrom("deployments")
      .select("id")
      .executeTakeFirstOrThrow();
    const copies = (...names: TransferCopyName[]) => ({
      transferId,
      deploymentId: deployment.id,
      archiveId,
      copies: names.map((name) => ({
        name,
        url: `http://127.0.0.1:${port}${transferCopyDownloadPath(transferId, name)}`,
        ...transferCopySecrets({ dataKey, downloadToken }, name),
      })),
    });
    const arrived = join(root, `arrived-${transferId}`);
    // To a Mac both go to one computer; to a Cloud Computer each to its own.
    const bringing = mac
      ? [receiveCopies(arrived, mac, copies("host", "agent-home"))]
      : [
          receiveHostCopy(arrived, copies("host")),
          receiveAgentHomeMain([linuxHome], Readable.from([JSON.stringify(copies("agent-home"))])),
        ];
    const place = await agentHomePlace(mac ?? linuxHome);
    const there = agentHomeArrival(place, archiveId).directories["agent-home"];
    await vi.waitFor(
      async () => expect(await readFile(join(there, "AGENTS.md"), "utf8")).toBe("not yet\n"),
      { timeout: 20_000, interval: 50 },
    );
    // The database is on its way too: what is written, changed and removed from here on comes later.
    const { database } = hosts.at(-1)!.runtime.store;
    const looks = join(
      source.dataDirectory,
      "main-computer-transfers",
      transferId,
      "database/looks",
    );
    await vi.waitFor(async () => expect(await readdir(looks)).toContain("0"), {
      timeout: 20_000,
      interval: 50,
    });
    await sql`insert into auth_rate_limits (id, key, count, last_request)
      values (${`${transferId} new`}, ${`new ${transferId}`}, 0, 0)`.execute(database);
    await sql`delete from auth_rate_limits where id = ${`${transferId} removed`}`.execute(database);
    await sql`update auth_rate_limits set key = ${transferId} where id = 'changed'`.execute(
      database,
    );
    // Somebody goes on writing: that comes with the last look, after the seal.
    await writeFile(written, last);
    await writeFile(join(source.dataDirectory, "attachments", "note.txt"), "attached\n");
    await captured.change!.seal.seal(transferId);
    await state.writeChange({ ...offer, step: "backing-up", copied: true });
    await captured.change!.archive.write({
      transferId,
      archiveId,
      dataKey: Buffer.from(dataKey, "base64"),
      copied: true,
    });
    expect(new Set(await Promise.all(bringing))).toEqual(new Set([0]));
    // Its service starts it again while the move may still be given up, and so after the switch too,
    // when the Opensteer that moved answers at the same address and knows no copy.
    bringAgentHomeAgain = () => {
      const { copies: offered, ...offer } = copies("agent-home");
      return arriveAgentHome(mac ?? linuxHome, { ...offer, ...offered[0]! });
    };
    const completionToken = `otc_${randomBytes(32).toString("base64url")}`;
    moves.set(transferId, {
      fromEpoch,
      completionToken,
      credential: `osc_${randomBytes(32).toString("base64url")}`,
    });
    return async (target: HostConfig) => {
      const adopt = (folder?: string) =>
        adoptDeployment(
          target,
          {
            sealed: createReadStream(transferArchiveFile(source.dataDirectory, transferId)),
            dataKey: Buffer.from(dataKey, "base64"),
          },
          {
            completion: { transferId, completionToken, fromEpoch },
            ...(folder ? { arrived: folder } : {}),
          },
        );
      await emptyDatabase(target.databaseUrl);
      // Without the files that came first the archive alone is refused, and nothing is adopted.
      await expect(adopt()).rejects.toThrow(/have not all arrived/u);
      const adopted = await adopt(arrived);
      // The database came with them, with all that was written since; the archive carried only the key.
      expect(adopted.manifest.database.looks?.last).toBeGreaterThanOrEqual(1);
      const here = createDatabase({ connectionString: target.databaseUrl, maxConnections: 1 });
      try {
        const { rows } = await sql<{
          id: string;
          text: string;
        }>`select id, key as text from auth_rate_limits
          where id = 'changed' or id like ${`${transferId}%`} order by id`.execute(here);
        expect(rows).toEqual([
          { id: "changed", text: transferId },
          { id: `${transferId} new`, text: `new ${transferId}` },
        ]);
      } finally {
        await here.destroy();
      }
      expect(await readFile(join(target.dataDirectory, "attachments", "note.txt"), "utf8")).toBe(
        "attached\n",
      );
      return adopted;
    };
  };
  const sealFor = (source: HostConfig, fromEpoch: number, mac?: string) =>
    filesFirst ? sealAfterCopies(source, fromEpoch, mac) : seal(source, fromEpoch);
  try {
    // Start with a Mac signed in to the test Account. Each move rotates its credential.
    const source: HostConfig = {
      ...privateMachineHostConfig(port, join(root, "original"), original.url),
      postgresBinDirectory: bin,
      mainComputer: "mac",
    };
    // The folder agents there work in, and write into their links.
    const macHome = await onAnotherDisk(source.personal!.agentHome);
    const first = await startHost(source);
    await claimPrivateMachineOwner(first.host, source);
    const now = new Date();
    await first.host.store.database
      .insertInto("personalRemoteAccountLink")
      .values({
        singletonKey: "opensteer-account",
        challengeId: "chl_mac",
        grantId: "grt_mac",
        issuer: accountOrigin,
        hostCredential,
        linkGeneration,
        state: "active",
        subject,
        linkedAt: now,
        updatedAt: now,
      })
      .execute();
    await first.close();
    const initial = await startHost(source);
    const originalId = createId("runner");
    const sourceRunner = await startRunner(await localToken(initial.host, source), {
      config: source,
      id: originalId,
      data: join(root, "original-runner"),
    });
    await vi.waitFor(
      async () =>
        expect(
          (await findPersonalSettings(initial.host.store.database))?.agentHome.computerId,
        ).toBe(originalId),
      { timeout: 20_000, interval: 50 },
    );
    await mkdir(join(macHome, "memory"), { recursive: true });
    await writeFile(join(macHome, "AGENTS.md"), "from the Mac\n", { mode: 0o640 });
    await writeFile(join(macHome, "memory", "MEMORY.md"), "remember the Mac\n");
    await symlink("AGENTS.md", join(macHome, "CLAUDE.md"));
    const ownerId = (await findPersonalSettings(initial.host.store.database))!.ownerId;
    const store = initial.host.store;
    const originalEnvironment = source.personal!.environmentId;
    const harness = await vi.waitFor(
      async () => {
        const instance = (
          await store.listHarnessInstances({ environmentIds: [originalEnvironment] })
        ).find((row) => row.driverKind === "native");
        if (
          !instance ||
          (await store.getHarnessCatalog(originalEnvironment, instance.id))?.status !== "ready"
        )
          throw new Error("Waiting for the test engine");
        return instance;
      },
      { timeout: 20000 },
    );
    const setupTime = async (home: typeof store) =>
      (
        await home.database
          .selectFrom("personalSettings")
          .select("aiSetupDoneAt")
          .executeTakeFirstOrThrow()
      ).aiSetupDoneAt;
    const originalSetup = await setupTime(store);
    expect(originalSetup).not.toBeNull();
    const {
      thread: { id: threadId },
    } = await store.createThread({
      createdBy: ownerId,
      environmentId: originalEnvironment,
      harnessInstanceId: harness.id,
      idempotencyKey: "handover",
      title: "Links across a move",
      modelSelection: {
        providerId: ModelProviderIdSchema.parse("native"),
        modelId: ModelIdSchema.parse("test-model"),
        options: {},
      },
    });
    const { run } = await store.enqueueThreadInput({
      requestedBy: ownerId,
      threadId,
      policy: "queue",
      source: { kind: "human" },
      idempotencyKey: "read-file",
      content: [{ type: "text", text: "Read a file" }],
    });
    const runId = run!.id;
    await vi.waitFor(
      async () => {
        const row = await store.database
          .selectFrom("runs")
          .select("status")
          .where("id", "=", runId)
          .executeTakeFirstOrThrow();
        expect(row.status).toBe("completed");
      },
      { timeout: 20000 },
    );
    const checkLinks = async (expected: string) => {
      const files = (captured.servers.at(-1) as HostServerDependencies).transcriptFiles!;
      for (const path of [join(macHome, "AGENTS.md"), "AGENTS.md"]) {
        expect(
          await files.open(
            { threadId, source: { kind: "path", runId, path } },
            { userId: ownerId, sessionId: "transfer" },
          ),
        ).toMatchObject({ status: "ok", preview: { kind: "text", text: expected } });
      }
    };
    await checkLinks("from the Mac\n");
    const toCloud = await sealFor(source, 1);
    await sourceRunner.stop();
    await initial.close();
    await writeFile(join(macHome, "AGENTS.md"), "stale on the Mac\n");
    const adopted = await toCloud(config);
    expect(adopted.adoption.formerMainRunnerIds).toEqual([originalId]);
    const handover = agentHomeHandoverDirectory(config.dataDirectory);
    if (filesFirst) {
      // It never waits on the Home's disk: it is beside the place where it belongs.
      expect(existsSync(handover)).toBe(false);
      expect(existsSync(linuxHome)).toBe(false);
      expect(await readdir(join(linuxHome, ".."))).toContainEqual(
        expect.stringContaining(".arriving-arc_"),
      );
    } else {
      expect(await readFile(join(handover, "AGENTS.md"), "utf8")).toBe("from the Mac\n");
      expect(existsSync(linuxHome)).toBe(false);
    }
    const { host, close } = await startHost();
    await vi.waitFor(() => expect(completed).toEqual(["cloud-computer"]), { timeout: 10_000 });
    expect(await bringAgentHomeAgain()).toBe(0);
    const enrollment = await host.app.inject({
      method: "POST",
      url: managedWorkspaceEnrollmentPath,
      headers: { host: "cc-home.example.test", "x-forwarded-proto": "https" },
      payload: permit,
    });
    expect(enrollment.statusCode).toBe(200);
    let runner = await startRunner(enrollment.json<{ token: string }>().token);
    await vi.waitFor(
      async () => {
        const row = await host.store.database
          .selectFrom("personalSettings")
          .select(["agentHomeRebind", "agentHomeComputerId"])
          .executeTakeFirstOrThrow();
        expect(row).toEqual({ agentHomeRebind: false, agentHomeComputerId: runnerId });
        expect(existsSync(handover)).toBe(false);
      },
      { timeout: 20_000, interval: 50 },
    );
    expect(await readFile(join(linuxHome, "AGENTS.md"), "utf8")).toBe("from the Mac\n");
    expect(await readlink(join(linuxHome, "CLAUDE.md"))).toBe("AGENTS.md");
    await checkLinks("from the Mac\n");
    expect(await readFile(join(linuxHome, "memory", "MEMORY.md"), "utf8")).toBe(
      "remember the Mac\n",
    );
    expect((await readdir(linuxHome)).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "memory"]);
    // The Linux computer remembers it placed this handover, so a retry never places it again.
    expect(await readdir(join(runnerDataDir, "agent-home-handovers"))).toEqual([
      expect.stringMatching(/^ahs_[A-Za-z0-9_-]+\.placed$/),
    ]);
    // Agent home is served from the Linux computer.
    const page = await host.files.list({ parentKey: "", limit: 50 });
    expect(page.entries.map((entry) => entry.name).sort()).toEqual([
      "AGENTS.md",
      "CLAUDE.md",
      "memory",
    ]);

    // The Host offers nothing more: a reconnect binds as any established Agent home does.
    await runner.stop();
    runner = await startRunner();
    await vi.waitFor(
      async () =>
        expect((await host.files.list({ parentKey: "", limit: 5 })).entries).toHaveLength(3),
      {
        timeout: 20_000,
        interval: 50,
      },
    );

    expect(await setupTime(host.store)).toEqual(originalSetup);

    // A copy for a move or a backup is read on the Linux computer, as it is now.
    await writeFile(join(linuxHome, "AGENTS.md"), "edited on Linux\n");
    const exported = async () => {
      const latest = captured.servers.at(-1) as HostServerDependencies;
      const output = new PassThrough();
      const archived = buffer(output);
      await latest.exportArchive!(output);
      return archived;
    };
    {
      const archive = await exported();
      const out = join(root, "unpacked");
      await unpackArchive({ unauthenticatedPlain: Readable.from([archive]) }, async () => {
        await mkdir(out);
        return {
          databaseDumpPath: join(out, "database.dump"),
          trees: Object.fromEntries(
            (
              [
                "host/plugins",
                "host/attachments",
                "host/apps",
                "host/media-blobs",
                "host/output-images",
                "host/ui-builds",
                "agent-home",
              ] as const
            ).map((tree) => [tree, join(out, tree.replace("/", "-"))]),
          ) as Record<ArchiveTreeRoot, string>,
        };
      });
      expect(await readFile(join(out, "agent-home", "AGENTS.md"), "utf8")).toBe(
        "edited on Linux\n",
      );
      expect(await readFile(join(out, "agent-home", "memory", "MEMORY.md"), "utf8")).toBe(
        "remember the Mac\n",
      );
    }

    // A connected copy never needs a wake. With the computer asleep, an export requests one
    // wake and waits for this Runner to finish reconnecting before taking the snapshot.
    expect(wake).not.toHaveBeenCalled();
    await runner.stop();
    await writeFile(join(linuxHome, "AGENTS.md"), "survived sleep\n");
    wake.mockImplementationOnce(async () => {
      runner = await startRunner();
      return new Response(null, { status: 204 });
    });
    expect((await exported()).byteLength).toBeGreaterThan(0);
    expect(wake).toHaveBeenCalledTimes(1);

    // A manual stop is definitive. No local files can stand in for the computer's Agent home.
    await runner.stop();
    await expect(exported()).rejects.toMatchObject({
      code: "folder_unavailable",
      message: expect.stringMatching(/stopped manually/),
    });
    expect(wake).toHaveBeenCalledTimes(2);

    // Move the actual sealed archive into a fresh database, directory, origin and Runner.
    // A stale path on the previous machine must never substitute for the restored files.
    runner = await startRunner();
    await vi.waitFor(
      async () => {
        expect((await host.files.list({ parentKey: "", limit: 5 })).entries).toHaveLength(3);
      },
      { timeout: 20_000, interval: 50 },
    );
    destination = await cloneTestDatabase("host");
    const local: HostConfig = {
      ...privateMachineHostConfig(port, join(root, "mac"), destination.url),
      postgresBinDirectory: bin,
      mainComputer: "mac",
    };
    const localHome = local.personal!.agentHome;
    const localPlace = await onAnotherDisk(localHome);
    const toMac = await sealFor(config, 2, localHome);
    await runner.stop();
    await close();
    await writeFile(join(linuxHome, "AGENTS.md"), "stale after the move\n");

    const moved = await toMac(local);
    expect(moved.adoption.formerMainRunnerIds).toEqual([runnerId]);
    const back = await startHost(local);
    await vi.waitFor(() => expect(completed).toEqual(["cloud-computer", "mac"]), {
      timeout: 10_000,
    });
    expect(await bringAgentHomeAgain()).toBe(0);
    const token = await localToken(back.host, local);
    const mac = createId("runner");
    const macRunner = await startRunner(token, {
      config: local,
      data: join(root, "mac-runner"),
      id: mac,
    });
    await vi.waitFor(
      async () => {
        const settings = await back.host.store.database
          .selectFrom("personalSettings")
          .select(["agentHomeRebind", "agentHomePath"])
          .executeTakeFirstOrThrow();
        expect(settings).toEqual({ agentHomeRebind: false, agentHomePath: localPlace });
        expect(await setupTime(back.host.store)).toEqual(originalSetup);
        expect((await findPersonalSettings(back.host.store.database))?.agentHome.computerId).toBe(
          mac,
        );
        expect((await back.host.files.list({ parentKey: "", limit: 5 })).entries).toHaveLength(3);
      },
      { timeout: 15_000, interval: 100 },
    );
    expect(await readFile(join(localHome, "AGENTS.md"), "utf8")).toBe("survived sleep\n");
    expect(await readlink(join(localHome, "CLAUDE.md"))).toBe("AGENTS.md");
    expect(await realpath(localHome)).toBe(localPlace);
    await checkLinks("survived sleep\n");
    expect(await readFile(join(localHome, "memory", "MEMORY.md"), "utf8")).toBe(
      "remember the Mac\n",
    );
    expect(wake).toHaveBeenCalledTimes(2);

    // There again. The Linux computer slept meanwhile and still has everything of its first stay.
    // The Home beside it is a new one, which drew another place for its main computer.
    await writeFile(join(localHome, "AGENTS.md"), "edited on the Mac again\n");
    // A move that was given up left its files there: they go once this one has all of its own.
    await mkdir(`${linuxHome}.arriving-arc_${randomUUID()}`);
    const toCloudAgain = await sealFor(local, 3);
    await macRunner.stop();
    await back.close();
    const again = managedLinuxConfig(
      database.url,
      join(root, "again"),
      port,
      createId("environment"),
      bin,
      linuxHome,
    );
    expect((await toCloudAgain(again)).adoption).toMatchObject({
      formerMainRunnerIds: [mac],
      promotedRunnerId: runnerId,
    });
    const returned = await startHost(again);
    await vi.waitFor(() => expect(completed).toEqual(["cloud-computer", "mac", "cloud-computer"]), {
      timeout: 10_000,
    });
    expect(await bringAgentHomeAgain()).toBe(0);
    const renewed = await returned.host.app.inject({
      method: "POST",
      url: managedWorkspaceEnrollmentPath,
      headers: { host: "cc-home.example.test", "x-forwarded-proto": "https" },
      payload: permit,
    });
    expect(renewed.statusCode, renewed.body).toBe(200);
    // The same computer in the same place, so its folder and its sign-ins are still its own.
    const grant = renewed.json<{ token: string; runnerId?: string; mainEnvironment: string }>();
    expect(grant).toMatchObject({ runnerId, mainEnvironment: environmentId });
    await startRunner(grant.token);
    await vi.waitFor(
      async () => {
        const settings = await returned.host.store.database
          .selectFrom("personalSettings")
          .select(["agentHomeRebind", "agentHomeComputerId"])
          .executeTakeFirstOrThrow();
        expect(settings).toEqual({ agentHomeRebind: false, agentHomeComputerId: runnerId });
        expect((await returned.host.files.list({ parentKey: "", limit: 5 })).entries).toHaveLength(
          3,
        );
      },
      { timeout: 20_000, interval: 50 },
    );
    expect(await readFile(join(linuxHome, "AGENTS.md"), "utf8")).toBe("edited on the Mac again\n");
    const beside = await readdir(join(linuxHome, ".."));
    expect(beside.filter((name) => name.includes(".arriving-"))).toEqual([]);
    const aside = beside.find((name) => name.includes(".before-ahs_"))!;
    expect(await readFile(join(linuxHome, "..", aside, "AGENTS.md"), "utf8")).toBe(
      "stale after the move\n",
    );
    // No second computer stands for the one that came back.
    const computers = await returned.host.store.database
      .selectFrom("runners")
      .select(["id", "kind"])
      .where("revokedAt", "is", null)
      .where("kind", "!=", "managed")
      .orderBy("kind", "desc")
      .orderBy("id")
      .execute();
    expect(computers).toEqual([
      { id: runnerId, kind: "main" },
      ...[originalId, mac].sort().map((id) => ({ id, kind: "local" })),
    ]);
  } finally {
    for (const runner of runners) await runner.stop().catch(() => undefined);
    for (const owned of hosts) await owned.close().catch(() => undefined);
    await original.drop();
    await destination?.drop();
    await database.drop();
    await rm(root, { recursive: true, force: true });
  }
}
