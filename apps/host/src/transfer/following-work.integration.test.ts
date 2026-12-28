import { ofNoCompany } from "@opensteer/database/test-support/company";
import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
} from "@opensteer/control-plane-protocol/main-computer";
import {
  createId,
  ModelIdSchema,
  ModelProviderIdSchema,
  type EnvironmentId,
  type ThreadId,
  type TriggerId,
} from "@opensteer/core";
import {
  createDatabase,
  findPersonalSettings,
  followingWork,
  TriggerStore,
} from "@opensteer/database";
import { commitPersonalMutation, wakeWatches } from "@opensteer/database/personal-mutation";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import {
  HostTransferCompleteRequestSchema,
  hostTransferCompletePath,
} from "@opensteer/control-plane-protocol/main-computer-completion";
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
  ReconnectingHostConnection,
  RunnerRuntime,
} from "@opensteer/runner";
import {
  recordingDriver,
  type EngineConversation,
} from "../agents/recording-runner.test-support.js";
import type { HarnessSessionContext } from "@opensteer/harness";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { MainComputerChangePorts } from "../main-computer/main-computer-change.js";
import {
  newTransferArchiveSecrets,
  transferArchiveFile,
} from "../main-computer/transfer-archive.js";
import {
  claimPrivateMachineOwner,
  privateMachineHostConfig,
} from "../runtime/private-machine-host.test-support.js";
import { configurePersonalRemoteAccess } from "../runtime/personal-machine.test-support.js";
import { createHostRuntime, type PersonalHostRuntime } from "../runtime/runtime.js";
import { postgresTools } from "./postgres-tools.test-support.js";
import { adoptDeployment } from "./deployment-transfer.js";

const captured = vi.hoisted(() => ({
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
    OPENSTEER_AGENT_HOME: join(directory, "linux", "workspace"),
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

it("takes the person's tasks and automations along to a Cloud Computer, once each, and back to a Mac", async () => {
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
  const hosts: { runtime: PersonalHostRuntime; close: () => Promise<void> }[] = [];
  const startHost = async (settings = config) => {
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
    computer?: {
      config: HostConfig;
      data: string;
      id: typeof runnerId;
      /** It connects as a device, not as the main computer. */
      environment?: EnvironmentId;
      conversations?: EngineConversation[];
      contexts?: HarnessSessionContext[];
      accountLabel?: string;
    },
  ) => {
    const machine = computer?.config ?? config;
    const mainId = computer?.id ?? runnerId;
    const data = computer?.data ?? runnerDataDir;
    const mainEnvironment = computer?.environment ?? machine.personal!.environmentId;
    const runnerConfig = parseRunnerConfig({
      OPENSTEER_MODE: "development",
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_URL: `http://127.0.0.1:${port}`,
      OPENSTEER_ENVIRONMENT_ID: mainEnvironment,
      OPENSTEER_RUNNER_ID: mainId,
      OPENSTEER_RUNNER_DATA_DIR: data,
      OPENSTEER_RUNNER_MODULES: "agents",
      ...(computer?.environment ? { OPENSTEER_RUNNER_KIND: "local" } : {}),
      ...(enrollmentToken ? { OPENSTEER_RUNNER_ENROLLMENT_TOKEN: enrollmentToken } : {}),
    });
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const containment = new ExecutionContainment({ bootId, dataDirectory: data });
    const earlierBoots = await containment.reapEarlierBoots();
    const helperBinary = resolve("apps/runner/native-fs-helper/opensteer-native-fs-test");
    const hostTransport = createHostTransport({
      hostOrigin: new URL(`http://127.0.0.1:${port}`),
      mode: "development",
    });
    const harnesses = new HarnessRegistry();
    harnesses.registerDriver(
      recordingDriver(
        computer?.contexts ?? [],
        undefined,
        computer?.conversations ?? [],
        computer?.accountLabel,
      ),
    );
    const identityStore = new FileRunnerIdentityStore({
      dataDirectory: data,
      environmentId: mainEnvironment,
      runnerId: mainId,
    });
    const identity = await identityStore.loadOrCreate();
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
      projectContinuationIdentity: providerContinuationIdentityProjector(identity.privateKey),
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
      identity,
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
    return async (target: HostConfig, promoteRunnerId?: typeof runnerId) => {
      await emptyDatabase(target.databaseUrl);
      return adoptDeployment(
        target,
        {
          sealed: createReadStream(transferArchiveFile(source.dataDirectory, transferId)),
          dataKey: key,
        },
        {
          completion: { transferId, completionToken, fromEpoch },
          ...(promoteRunnerId ? { promoteRunnerId } : {}),
        },
      );
    };
  };
  try {
    // Start with a Mac signed in to the test Account. Each move rotates its credential.
    const source: HostConfig = {
      ...privateMachineHostConfig(port, join(root, "original"), original.url),
      postgresBinDirectory: bin,
      mainComputer: "mac",
    };
    const first = await startHost(source);
    const owner = await claimPrivateMachineOwner(first.host, source);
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
      accountLabel: "me@example.test",
    });
    await vi.waitFor(
      async () =>
        expect(
          (await findPersonalSettings(initial.host.store.database))?.agentHome.computerId,
        ).toBe(originalId),
      { timeout: 20_000, interval: 50 },
    );
    const macHome = source.personal!.agentHome;
    await mkdir(join(macHome, "taxes-2026"), { recursive: true });
    await writeFile(join(macHome, "AGENTS.md"), "from the Mac\n");
    await writeFile(join(macHome, "taxes-2026", "notes.md"), "taxes\n");
    const outside = join(root, "mac-project");
    await mkdir(outside);
    const ownerId = (await findPersonalSettings(initial.host.store.database))!.ownerId;
    type Store = typeof initial.host.store;
    const engineOn = (on: Store, environment: EnvironmentId) =>
      vi.waitFor(
        async () => {
          const instance = (await on.listHarnessInstances({ environmentIds: [environment] })).find(
            (row) => row.driverKind === "native",
          );
          if (
            !instance ||
            (await on.getHarnessCatalog(environment, instance.id))?.status !== "ready"
          )
            throw new Error("Waiting for the test engine");
          return instance;
        },
        { timeout: 20_000 },
      );
    const macEnvironment = source.personal!.environmentId;
    const macEngine = await engineOn(initial.host.store, macEnvironment);
    const task = async (title: string, folder?: string) =>
      (
        await initial.host.store.createThread({
          createdBy: ownerId,
          environmentId: macEnvironment,
          harnessInstanceId: macEngine.id,
          idempotencyKey: title,
          title,
          ...(folder ? { folder } : {}),
          modelSelection: {
            providerId: ModelProviderIdSchema.parse("native"),
            modelId: ModelIdSchema.parse("test-model"),
            options: {},
          },
        })
      ).thread.id;
    const say = (on: Store, threadId: ThreadId, text: string) =>
      on.enqueueThreadInput({
        requestedBy: ownerId,
        threadId,
        policy: "queue",
        source: { kind: "human" },
        idempotencyKey: text,
        content: [{ type: "text", text }],
      });
    const runsOf = (on: Store, threadId: ThreadId) =>
      on.database
        .selectFrom("runs")
        .select(["status", "environmentId", "reportContext"])
        .where("threadId", "=", threadId)
        .orderBy("runOrdinal")
        .execute();
    const answered = async (on: Store, threadId: ThreadId, runs: number) =>
      vi.waitFor(
        async () => {
          const rows = await runsOf(on, threadId);
          expect(rows.map(({ status }) => status)).toEqual(Array(runs).fill("completed"));
          return rows;
        },
        { timeout: 20_000, interval: 50 },
      );
    const place = (on: Store, threadId: ThreadId) =>
      on.database
        .selectFrom("threads")
        .select(["environmentId", "folder", "followsMainComputer"])
        .where("id", "=", threadId)
        .executeTakeFirstOrThrow();

    const own = {
      environmentId: macEnvironment,
      harnessInstanceId: macEngine.id,
      modelSelection: {
        providerId: ModelProviderIdSchema.parse("native"),
        modelId: ModelIdSchema.parse("test-model"),
        options: {},
      },
    };
    await initial.host.store.rememberExecutionChoice(ownerId, { selection: own });
    // Accounts the Cloud Computer has nothing like: the engine through two gateways of the person's.
    const [otherGateway, gateway] = await Promise.all(
      ["Another gateway", "My gateway"].map((name) =>
        initial.host.store.createHarnessInstance({
          config: { baseUrl: `https://${name.replace(" ", "-").toLowerCase()}.example.test` },
          driverKind: macEngine.driverKind,
          environmentId: macEnvironment,
          name,
          sourceId: "gateway",
          stateKind: "isolated",
        }),
      ),
    );
    const throughGateway = (
      await initial.host.store.createThread({
        createdBy: ownerId,
        environmentId: macEnvironment,
        harnessInstanceId: gateway!.id,
        idempotencyKey: "Through my gateway",
        title: "Through my gateway",
        modelSelection: own.modelSelection,
      })
    ).thread.id;
    // Two more of the same provider, for the same address: one with work, one kept for later.
    const [second] = await Promise.all(
      ["Native 2", "Native 3"].map((name) =>
        initial.host.store.createHarnessInstance({
          config: {},
          driverKind: macEngine.driverKind,
          environmentId: macEnvironment,
          name,
          sourceId: macEngine.sourceId,
          stateKind: "isolated",
        }),
      ),
    );
    const onSecond = (
      await initial.host.store.createThread({
        createdBy: ownerId,
        environmentId: macEnvironment,
        harnessInstanceId: second!.id,
        idempotencyKey: "On my second account",
        title: "On my second account",
        modelSelection: own.modelSelection,
      })
    ).thread.id;
    // Background work never runs on the second one, and prefers the gateway.
    const homeSettings = JSON.stringify({
      backgroundModels: {
        naming: [{ engine: "codex", account: gateway!.id }],
        excludedAccounts: [second!.id],
      },
    });
    const forBackground = async (on: Store) => {
      const { settings } = await on.getAgentHomeSettings(ownerId);
      return {
        prefers: settings.backgroundModels?.naming?.map(({ account }) => account),
        without: settings.backgroundModels?.excludedAccounts,
      };
    };
    await writeFile(join(macHome, "settings.json"), homeSettings);
    await vi.waitFor(
      async () =>
        expect(await forBackground(initial.host.store)).toEqual({
          prefers: [gateway!.id],
          without: [second!.id],
        }),
      { timeout: 20_000, interval: 50 },
    );
    /** The accounts of that provider on a computer, and which one ran the task on the second. */
    const accountsOf = async (on: Store, environment: EnvironmentId) => ({
      names: (await on.listHarnessInstances({ environmentIds: [environment] }))
        .filter(({ sourceId }) => sourceId === macEngine.sourceId)
        .map(({ name }) => name)
        .sort(),
      ranOn: (
        await on.database
          .selectFrom("runs")
          .select("harnessInstanceId")
          .where("threadId", "=", onSecond)
          .where("environmentId", "=", environment)
          .execute()
      ).map(({ harnessInstanceId }) => harnessInstanceId),
    });
    /** What new tasks start on, and what the task on the gateway runs on. */
    const choices = async (on: Store) => ({
      newTasks: (await on.getExecutionPreferences(ownerId)).history,
      throughGateway: await on.database
        .selectFrom("threads")
        .select(["environmentId", "harnessInstanceId", "modelSelection"])
        .where("id", "=", throughGateway)
        .executeTakeFirstOrThrow(),
    });

    const older = await task("Older task");
    const taxes = await task("Taxes", join(macHome, "taxes-2026"));
    const project = await task("A project on the Mac", outside);
    for (const [threadId, text] of [
      [older, "one"],
      [taxes, "two"],
      [project, "three"],
    ] as const) {
      await say(initial.host.store, threadId, text);
      await answered(initial.host.store, threadId, 1);
    }
    const automation = async (
      anchorThreadId: ThreadId,
      name: string,
      program: Pick<Parameters<TriggerStore["create"]>[0], "script" | "source"> = {
        script: { interpreter: null, text: "console.log('ran')" },
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
        },
      },
    ) =>
      (
        await new TriggerStore(initial.host.store.database).create({
          actorThreadId: null,
          anchorThreadId,
          createdBy: ownerId,
          idempotencyKey: name,
          name,
          ...program,
        })
      ).trigger.id;
    const daily = await automation(older, "Daily report");
    const weekly = await automation(project, "On the project");
    const inbox = await automation(older, "Inbox", {
      script: { interpreter: null, text: "setInterval(() => {}, 1000)" },
      source: { kind: "watch" },
    });
    /** Where the watch runs or may still run, and where it is to run. */
    const watching = async (on: Store) =>
      (
        await on.database
          .selectFrom("triggerWatchActivations")
          .select(["environmentId", "desired", "observed"])
          .where("triggerId", "=", inbox)
          .orderBy("createdAt")
          .execute()
      )
        .filter(({ desired, observed }) => desired === "active" || observed !== "stopped")
        .map(({ environmentId, observed }) => ({ environmentId, observed }));
    const watchedAt = (on: Store, environment: EnvironmentId) =>
      vi.waitFor(
        async () =>
          expect(await watching(on)).toEqual([{ environmentId: environment, observed: "running" }]),
        { timeout: 20_000, interval: 50 },
      );
    // As the Home does for one it was asked to make.
    await commitPersonalMutation(initial.host.store.database, (tx) =>
      wakeWatches(tx, macEnvironment),
    );
    await watchedAt(initial.host.store, macEnvironment);
    const firings = (on: Store, triggerId: TriggerId) =>
      on.database
        .selectFrom("triggerOccurrences")
        .select(["status", "environmentId"])
        .where("triggerId", "=", triggerId)
        .orderBy("createdAt")
        .execute();
    expect(await followingWork(initial.host.store.database, ownerId)).toEqual({
      tasks: 4,
      automations: 2,
      staying: { tasks: 1, automations: 1, folders: [outside] },
    });

    // Its other devices reach it by its Account's address, as the Mac will afterwards.
    await configurePersonalRemoteAccess(
      { runtime: initial.host, ownerHeaders: owner },
      { schemaVersion: 1, mode: "private", routeOrigin: home },
    );
    // The Mac's Runner is gone first, so what the person still asks waits in the copy.
    await sourceRunner.stop();
    await say(initial.host.store, older, "four, before the move");
    await say(initial.host.store, onSecond, "for the second account only");
    const toCloud = await seal(source, 1);
    await initial.close();
    await toCloud(config);
    const { host, close } = await startHost();
    await vi.waitFor(() => expect(completed).toEqual(["cloud-computer"]), { timeout: 10_000 });
    const cloud = host.store;
    // Until the new main computer connects nothing starts, on either computer. The Mac is back
    // already, as a device, and two automations came due once.
    const asDevice = join(root, "mac-as-device");
    await cp(join(root, "original-runner"), asDevice, { recursive: true });
    const onTheMac: EngineConversation[] = [];
    const mac = await startRunner(undefined, {
      config,
      id: originalId,
      data: asDevice,
      environment: macEnvironment,
      conversations: onTheMac,
      accountLabel: "me@example.test",
    });
    for (const id of [daily, weekly])
      await cloud.database
        .updateTable("triggers")
        .set({ nextFireAt: new Date(Date.now() - 1_000) })
        .where("id", "=", id)
        .execute();
    await new TriggerStore(cloud.database).claimDueSchedules();
    await say(cloud, project, "five, on the Mac");
    expect(await place(cloud, older)).toMatchObject({ followsMainComputer: true });
    // The Mac says nothing of its earlier boot runs any more, and does not start the watch again.
    await vi.waitFor(
      async () =>
        expect(await watching(cloud)).toEqual([
          { environmentId: macEnvironment, observed: "stopped" },
        ]),
      { timeout: 20_000, interval: 50 },
    );
    expect((await runsOf(cloud, older)).map(({ status }) => status)).toEqual([
      "completed",
      "queued",
    ]);
    for (const id of [daily, weekly])
      expect(await firings(cloud, id)).toEqual([
        { status: "pending", environmentId: macEnvironment },
      ]);

    // The Cloud Computer connects: the older tasks go on there, with what waited in them.
    const enrollment = await host.app.inject({
      method: "POST",
      url: managedWorkspaceEnrollmentPath,
      headers: { host: "cc-home.example.test", "x-forwarded-proto": "https" },
      payload: permit,
    });
    expect(enrollment.statusCode).toBe(200);
    const inTheCloud: EngineConversation[] = [];
    const contexts: HarnessSessionContext[] = [];
    const linux = await startRunner(enrollment.json<{ token: string }>().token, {
      config,
      id: runnerId,
      data: runnerDataDir,
      conversations: inTheCloud,
      contexts,
    });
    const rows = await answered(cloud, older, 2);
    expect(rows[1]).toMatchObject({
      environmentId,
      reportContext: { executionChange: { kind: "handoff", toMainComputer: true } },
    });
    expect(await place(cloud, older)).toEqual({
      environmentId,
      folder: null,
      followsMainComputer: false,
    });
    // The person's choices came along. The gateway waits for its sign-in; nothing else runs there.
    const engine = await engineOn(cloud, environmentId);
    const copy = await vi.waitFor(
      async () => {
        const accounts = await cloud.listHarnessInstances({ environmentIds: [environmentId] });
        const found = accounts
          .filter(({ sourceId }) => sourceId === "gateway")
          .sort((a, b) => a.name.localeCompare(b.name));
        expect(found).toMatchObject([
          { config: otherGateway!.config, name: "Another gateway", isDefault: false },
          { config: gateway!.config, name: "My gateway", isDefault: false },
        ]);
        expect((await choices(cloud)).throughGateway.environmentId).toBe(environmentId);
        return found[1]!;
      },
      { timeout: 20_000, interval: 50 },
    );
    expect(await choices(cloud)).toEqual({
      newTasks: [{ ...own, environmentId, harnessInstanceId: engine.id }],
      throughGateway: {
        environmentId,
        harnessInstanceId: copy.id,
        modelSelection: own.modelSelection,
      },
    });
    // Each account is its own there too, and the message for the second never ran on the first.
    await answered(cloud, onSecond, 1);
    const { names, ranOn } = await accountsOf(cloud, environmentId);
    expect(names).toEqual(["Native", "Native 2", "Native 3"]);
    expect(ranOn).toHaveLength(1);
    // Each knows whose place it took, for the person to tell which sign-in goes where.
    for (const [id, cameFrom] of [
      [ranOn[0]!, second!.id],
      [engine.id, macEngine.id],
    ] as const)
      expect(await cloud.getHarnessInstance(id)).toMatchObject({
        cameFrom,
        wasSignedInAs: "me@example.test",
      });
    // The same file means the same accounts there.
    await writeFile(join(linuxHome, "settings.json"), homeSettings);
    await vi.waitFor(
      async () =>
        expect(await forBackground(cloud)).toEqual({
          prefers: [copy.id],
          without: [second!.id, ranOn[0]],
        }),
      { timeout: 20_000, interval: 50 },
    );
    await say(cloud, taxes, "six, in the folder that moved");
    await answered(cloud, taxes, 2);
    expect(await place(cloud, taxes)).toMatchObject({ environmentId, folder: "taxes-2026" });
    expect(contexts.map(({ workspacePath }) => workspacePath)).toEqual([
      linuxHome,
      linuxHome,
      join(linuxHome, "taxes-2026"),
    ]);
    // The next message goes on in the conversation begun there, and says nothing of a move.
    await say(cloud, older, "seven");
    expect((await answered(cloud, older, 3))[2]!.reportContext).not.toHaveProperty(
      "executionChange",
    );
    expect(inTheCloud.map(({ resumed }) => resumed)).toEqual([false, false, false, true]);
    // The automation that came due in between ran once, there.
    await vi.waitFor(
      async () =>
        expect(await firings(cloud, daily)).toEqual([{ status: "succeeded", environmentId }]),
      { timeout: 20_000 },
    );
    await watchedAt(cloud, environmentId);
    expect(await place(cloud, project)).toEqual({
      environmentId: macEnvironment,
      folder: outside,
      followsMainComputer: false,
    });
    // What stayed runs on the Mac, once each too.
    await answered(cloud, project, 2);
    await vi.waitFor(
      async () =>
        expect(await firings(cloud, weekly)).toEqual([
          { status: "succeeded", environmentId: macEnvironment },
        ]),
      { timeout: 20_000 },
    );
    expect(onTheMac.map(({ resumed }) => resumed)).toEqual([true]);

    // And back to the same Mac, by the same way: that device becomes the main computer again.
    expect(await followingWork(cloud.database, ownerId)).toEqual({
      tasks: 4,
      automations: 2,
      staying: { tasks: 0, automations: 0, folders: [] },
    });
    await mac.stop();
    const toMac = await seal(config, 2);
    await linux.stop();
    await close();
    destination = await cloneTestDatabase("host");
    const base = privateMachineHostConfig(port, join(root, "mac"), destination.url);
    const local: HostConfig = {
      ...base,
      personal: { ...base.personal!, environmentId: macEnvironment },
      postgresBinDirectory: bin,
      mainComputer: "mac",
    };
    await toMac(local, originalId);
    const back = await startHost(local);
    await vi.waitFor(() => expect(completed).toEqual(["cloud-computer", "mac"]), {
      timeout: 10_000,
    });
    const returned = back.host.store;
    // The Cloud Computer is off for good now: the copy already knew that its watch had ended.
    expect(await watching(returned)).toEqual([{ environmentId, observed: "stopped" }]);
    for (const id of [daily, weekly])
      await returned.database
        .updateTable("triggers")
        .set({ nextFireAt: new Date(Date.now() - 1_000) })
        .where("id", "=", id)
        .execute();
    await new TriggerStore(returned.database).claimDueSchedules();
    await say(returned, older, "eight, at home again");
    await say(returned, project, "nine, where it always was");
    const again: EngineConversation[] = [];
    await startRunner(undefined, {
      config: local,
      data: asDevice,
      accountLabel: "me@example.test",
      id: originalId,
      conversations: again,
    });
    const last = (await answered(returned, older, 4))[3]!;
    expect(last).toMatchObject({
      environmentId: macEnvironment,
      reportContext: { executionChange: { kind: "handoff", toMainComputer: true } },
    });
    expect((await answered(returned, project, 3))[2]!.reportContext).not.toHaveProperty(
      "executionChange",
    );
    expect(await choices(returned)).toEqual({
      newTasks: [own],
      throughGateway: {
        environmentId: macEnvironment,
        harnessInstanceId: gateway!.id,
        modelSelection: own.modelSelection,
      },
    });
    await say(returned, onSecond, "ten, on the second account at home");
    await answered(returned, onSecond, 2);
    expect(await accountsOf(returned, macEnvironment)).toEqual({
      names: ["Native", "Native 2", "Native 3"],
      ranOn: [second!.id],
    });
    expect(await forBackground(returned)).toEqual({
      prefers: [gateway!.id],
      without: [second!.id],
    });
    // Two go on in the conversation their engine still has here, the one that left included. The
    // second account's began in the cloud.
    expect(again.map(({ resumed }) => resumed)).toEqual([true, true, false]);
    expect(await place(returned, taxes)).toEqual({
      environmentId: macEnvironment,
      folder: "taxes-2026",
      followsMainComputer: false,
    });
    await watchedAt(returned, macEnvironment);
    // Each automation ran once more, and only there.
    await vi.waitFor(
      async () => {
        const there = { status: "succeeded", environmentId: macEnvironment };
        expect(await firings(returned, daily)).toEqual([
          { status: "succeeded", environmentId },
          there,
        ]);
        expect(await firings(returned, weekly)).toEqual([there, there]);
      },
      { timeout: 20_000 },
    );
  } finally {
    for (const runner of runners) await runner.stop().catch(() => undefined);
    for (const owned of hosts) await owned.close().catch(() => undefined);
    await original.drop();
    await destination?.drop();
    await database.drop();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
