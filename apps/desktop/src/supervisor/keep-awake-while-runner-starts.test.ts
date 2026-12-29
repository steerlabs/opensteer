import { generateKeyPairSync, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import {
  createId,
  DeploymentIdSchema,
  shippedHarnessKindRecord,
  shippedHarnessKinds,
  type DeploymentId,
  type EnvironmentId,
  type RunnerId,
} from "@opensteer/core";
import {
  signTestDiscoveryEnvelope,
  signTestPersonalAccessRoute,
  testHostAuthorityKeys,
} from "@opensteer/client/test-support";
import type { DesktopConfiguration } from "../config.js";
import type { HomeHost } from "../app/desktop-activity.js";
import { DesktopMenuBarService, type MenuBarDeviceHome } from "../app/menu-bar-service.js";
import {
  keepAwakePreferenceFileStore,
  PowerKeepAwakeService,
  type PowerMonitorLike,
  type PowerSaveBlockerLike,
} from "../app/power-keep-awake.js";
import {
  LocalRunnerDeploymentUnavailableError,
  type DesktopLocalRunnerTarget,
  type DesktopLocalRunnerTargetAuthority,
} from "./local-runner-authority.js";
import {
  LocalRunnerService,
  type LocalRunnerServiceDependencies,
  type UtilityProcessLike,
} from "./local-runner-service.js";

const temporaryDirectories: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

it("keeps persisted keep-awake enabled while an enrolled Mac mini Runner is starting with its Home asleep", async () => {
  const directory = await temporaryDirectory();
  const config = await configuration(directory);
  const targets = mutableTargetAuthority();
  const target = targets.add("https://asleep-home.opensteer.test");
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const runnerDataDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
  await mkdir(runnerDataDirectory, { recursive: true });
  writeTestIdentity(runnerDataDirectory, true, { environmentId, runnerId });
  await saveActiveMembership(directory, target, runnerId);

  const keepAwakeStore = keepAwakePreferenceFileStore(path.join(directory, "keep-awake.json"));
  await keepAwakeStore.write(true);
  const powerKeepAwake = new PowerKeepAwakeService({
    ...createAcPowerEnv(),
    store: keepAwakeStore,
  });
  await powerKeepAwake.load();
  expect(powerKeepAwake.enabled).toBe(true);
  expect(powerKeepAwake.holding).toBe(true);

  const children: FakeUtilityProcess[] = [];
  const forked = Promise.withResolvers<FakeUtilityProcess>();
  const secretsPosted = Promise.withResolvers<void>();
  const fork = vi.fn<LocalRunnerServiceDependencies["fork"]>((_modulePath, _args, forkOptions) => {
    const child = new FakeUtilityProcess(forkOptions.env, forkOptions.cwd, () =>
      secretsPosted.resolve(),
    );
    children.push(child);
    forked.resolve(child);
    return child;
  });
  const service = new LocalRunnerService(config, {
    appVersion: "0.1.430-insider",
    computerName: async () => "Cupboard Mac mini",
    confirmShutdown: async (_dataDirectory, proof) => proof !== undefined,
    fork,
    homeDirectory: config.dataDirectory,
    inspectIdentity: async (dataDirectory) => readTestIdentity(dataDirectory),
    restartDelayMs: () => 60_000,
    runtimeRelease: testRuntimeRelease(config.dataDirectory),
    targets,
    userEnvironment: testUserEnvironment(config.dataDirectory),
  });

  const unreachableHost: HomeHost = {
    "attention.get": vi.fn(async () => {
      throw new Error("Home is asleep");
    }) as unknown as HomeHost["attention.get"],
    "commands.dispatch": vi.fn(async () => {
      throw new Error("Home is asleep");
    }) as unknown as HomeHost["commands.dispatch"],
    "machines.list": vi.fn(async () => {
      throw new Error("Home is asleep");
    }) as unknown as HomeHost["machines.list"],
    "personal.shell.get": vi.fn(async () => {
      throw new Error("Home is asleep");
    }) as unknown as HomeHost["personal.shell.get"],
  };

  let lastPowerWrite: Promise<void> = Promise.resolve();
  const menuBar = new DesktopMenuBarService({
    hostedHome: async () => null,
    deviceHomes: async () =>
      Promise.all(
        [...(await service.joinedDeploymentIds())].map(async (deploymentId) => {
          const status = await service.status(deploymentId);
          return {
            deploymentId,
            name: "Home Mac",
            runner: status.runner.state,
            signedOut: status.membership?.sessionState === "sign-in-again",
            runnerId: status.runner.runnerId,
          };
        }),
      ),
    selected: () => ({ deploymentId: target.deploymentId }),
    host: () => unreachableHost,
    local: () => ({ apps: [], tabs: [] }),
    stop: () => ({ phase: "running", stoppedAt: null, problem: null }),
    openAtLogin: async () => ({ on: true, available: true }),
    onPowerStateObserved: ({ keepAwakeWhilePluggedIn }) => {
      if (keepAwakeWhilePluggedIn !== powerKeepAwake.enabled) {
        lastPowerWrite = powerKeepAwake.setEnabled(keepAwakeWhilePluggedIn);
      }
    },
    log: vi.fn(),
  });

  const restoring = service.startIfEnabled().catch(() => undefined);
  cleanups.push(async () => {
    powerKeepAwake.dispose();
    service.dispose();
    const stopping = service.shutdown().catch(() => undefined);
    for (const child of children) {
      if (!child.exited) child.emit("exit", 0);
    }
    await Promise.all([stopping, restoring, lastPowerWrite]);
  });

  const child = await forked.promise;
  await secretsPosted.promise;
  child.emit("message", {
    type: "runner.worker.ready",
    control: { port: 32123, token: randomUUID(), earlierBootsContained: true },
  });

  await menuBar.refresh();
  await lastPowerWrite;

  expect(powerKeepAwake.enabled).toBe(true);
  expect(powerKeepAwake.holding).toBe(true);
  expect(await keepAwakeStore.read()).toBe(true);
  expect((await service.status(target.deploymentId)).runner.runnerId).toBe(runnerId);
});

it("preserves keep-awake while a Home has no runnerId yet, and turns it off when signed out", async () => {
  const directory = await temporaryDirectory();
  const keepAwakeStore = keepAwakePreferenceFileStore(path.join(directory, "keep-awake.json"));
  await keepAwakeStore.write(true);
  const powerKeepAwake = new PowerKeepAwakeService({
    ...createAcPowerEnv(),
    store: keepAwakeStore,
  });
  await powerKeepAwake.load();

  const deploymentId = createId("deployment");
  let devices: MenuBarDeviceHome[] = [
    { deploymentId, name: "Home Mac", runner: "starting", signedOut: false, runnerId: null },
  ];
  let lastPowerWrite: Promise<void> = Promise.resolve();
  cleanups.push(async () => {
    powerKeepAwake.dispose();
    await lastPowerWrite;
  });
  const unreachableHost: HomeHost = {
    "attention.get": vi.fn(async () => {
      throw new Error("Home is asleep");
    }) as unknown as HomeHost["attention.get"],
    "commands.dispatch": vi.fn(async () => {
      throw new Error("Home is asleep");
    }) as unknown as HomeHost["commands.dispatch"],
    "machines.list": vi.fn(async () => {
      throw new Error("Home is asleep");
    }) as unknown as HomeHost["machines.list"],
    "personal.shell.get": vi.fn(async () => {
      throw new Error("Home is asleep");
    }) as unknown as HomeHost["personal.shell.get"],
  };
  const menuBar = new DesktopMenuBarService({
    hostedHome: async () => null,
    deviceHomes: async () => devices,
    selected: () => ({ deploymentId }),
    host: () => unreachableHost,
    local: () => ({ apps: [], tabs: [] }),
    stop: () => ({ phase: "running", stoppedAt: null, problem: null }),
    openAtLogin: async () => ({ on: true, available: true }),
    onPowerStateObserved: ({ keepAwakeWhilePluggedIn }) => {
      if (keepAwakeWhilePluggedIn !== powerKeepAwake.enabled) {
        lastPowerWrite = powerKeepAwake.setEnabled(keepAwakeWhilePluggedIn);
      }
    },
    log: vi.fn(),
  });

  await menuBar.refresh();
  await lastPowerWrite;
  expect(powerKeepAwake.enabled).toBe(true);
  expect(await keepAwakeStore.read()).toBe(true);

  devices = [
    { deploymentId, name: "Home Mac", runner: "disabled", signedOut: true, runnerId: null },
  ];
  await menuBar.refresh();
  await lastPowerWrite;
  expect(powerKeepAwake.enabled).toBe(false);
  expect(await keepAwakeStore.read()).toBe(false);
});

function createAcPowerEnv(): {
  readonly powerMonitor: PowerMonitorLike;
  readonly powerSaveBlocker: PowerSaveBlockerLike;
} {
  let nextId = 1;
  const started = new Set<number>();
  return {
    powerMonitor: {
      isOnBatteryPower: () => false,
      on() {
        return undefined;
      },
      removeListener() {
        return undefined;
      },
    },
    powerSaveBlocker: {
      start() {
        const id = nextId++;
        started.add(id);
        return id;
      },
      stop(id) {
        started.delete(id);
      },
      isStarted(id) {
        return started.has(id);
      },
    },
  };
}

class FakeUtilityProcess extends EventEmitter implements UtilityProcessLike {
  readonly dataDirectory: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly messages: unknown[] = [];
  readonly stderr = new PassThrough();
  readonly stdout = new PassThrough();
  readonly #onMessage: (() => void) | undefined;
  exited = false;
  kills = 0;

  constructor(
    environment: Readonly<Record<string, string>>,
    dataDirectory: string,
    onMessage?: () => void,
  ) {
    super();
    this.dataDirectory = dataDirectory;
    this.environment = environment;
    this.#onMessage = onMessage;
    this.once("exit", () => {
      this.exited = true;
    });
  }

  kill(): boolean {
    this.kills += 1;
    this.emit("exit", 143);
    return true;
  }

  postMessage(message: unknown): void {
    this.messages.push(message);
    this.#onMessage?.();
  }
}

function mutableTargetAuthority(): DesktopLocalRunnerTargetAuthority & {
  add(hostUrl: string): DesktopLocalRunnerTarget;
} {
  const targets = new Map<DeploymentId, DesktopLocalRunnerTarget>();
  const listeners = new Set<() => void>();
  return {
    add: (hostUrl) => {
      const deploymentId = createId("deployment");
      const keys = testHostAuthorityKeys();
      const authority = signTestDiscoveryEnvelope(
        {
          deploymentId,
          hostInstanceId: createId("hostInstance"),
          canonicalOrigin: "http://127.0.0.1:4310",
          hostKey: { algorithm: "Ed25519" },
          deploymentShape: { kind: "personal" },
        },
        keys,
      );
      const accessRoute = signTestPersonalAccessRoute(
        {
          authority: { ...authority.document, deploymentShape: { kind: "personal" } },
          documentVersion: 2,
          purpose: "opensteer-personal-access-route",
          route: { generation: 1, kind: "private", origin: hostUrl },
        },
        keys,
      );
      const target: DesktopLocalRunnerTarget = {
        authority,
        accessRoute,
        source: { kind: "manual" },
        deploymentId,
        deploymentShape: { kind: "personal" },
        hostUrl,
        key: `${deploymentId}:1`,
      };
      targets.set(deploymentId, target);
      return target;
    },
    isCurrent: async (candidate) => targets.get(candidate.deploymentId)?.key === candidate.key,
    resolve: async (deploymentIdInput) => {
      const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
      const target = targets.get(deploymentId);
      if (!target) throw new LocalRunnerDeploymentUnavailableError("Deployment is unavailable.");
      return target;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

async function saveActiveMembership(
  directory: string,
  target: DesktopLocalRunnerTarget,
  runnerId: RunnerId,
): Promise<void> {
  const file = path.join(directory, "runner", "desktop-runner.json");
  await mkdir(path.dirname(file), { recursive: true });
  const saved = {
    state: "active",
    generation: 1,
    runnerId,
    provenance: target.source,
    hostAuthority: target.authority,
    lastVerifiedRoute: { origin: target.hostUrl, accessRoute: target.accessRoute },
    runnerName: "Cupboard Mac mini",
    erasePending: false,
    leaveProof: null,
  };
  await writeFile(file, JSON.stringify({ version: 6, runners: { [target.deploymentId]: saved } }), {
    mode: 0o600,
  });
}

function identityPath(dataDirectory: string): string {
  return path.join(dataDirectory, "identity.json");
}

function writeTestIdentity(
  dataDirectory: string,
  enrolled: boolean,
  identity?: { readonly environmentId: string; readonly runnerId: string },
): void {
  const existing = existsSync(identityPath(dataDirectory))
    ? JSON.parse(readFileSync(identityPath(dataDirectory), "utf8"))
    : null;
  const pair = generateKeyPairSync("ed25519");
  writeFileSync(
    identityPath(dataDirectory),
    JSON.stringify({
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      version: 3,
      lastConnectionGeneration: enrolled ? Math.max(1, existing?.lastConnectionGeneration ?? 0) : 0,
      privateKeyPem:
        existing?.privateKeyPem ??
        pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      publicKeyPem:
        existing?.publicKeyPem ?? pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      environmentId: identity?.environmentId ?? existing?.environmentId ?? createId("environment"),
      runnerId: identity?.runnerId ?? existing?.runnerId ?? createId("runner"),
    }),
    { mode: 0o600 },
  );
}

function readTestIdentity(dataDirectory: string) {
  if (!existsSync(identityPath(dataDirectory))) return null;
  const stored = JSON.parse(readFileSync(identityPath(dataDirectory), "utf8")) as {
    lastConnectionGeneration: number;
    environmentId: EnvironmentId;
    runnerId: RunnerId;
  };
  return {
    enrolled: stored.lastConnectionGeneration > 0,
    environmentId: stored.environmentId,
    runnerId: stored.runnerId,
  };
}

async function configuration(directory: string): Promise<DesktopConfiguration> {
  const helper = path.join(directory, "opensteer-native-fs");
  const browserHarness = path.join(directory, "browser-harness");
  const node = path.join(directory, "node");
  const skills = path.join(directory, "agent-skills");
  const worker = path.join(directory, "runner-worker.js");
  const harnesses = shippedHarnessKinds.map((kind) => path.join(directory, kind));
  await Promise.all([
    mkdir(skills, { recursive: true }),
    writeFile(browserHarness, "browser-harness", { mode: 0o700 }),
    ...harnesses.map((harness) => writeFile(harness, path.basename(harness), { mode: 0o700 })),
    writeFile(helper, "helper", { mode: 0o700 }),
    writeFile(node, "node", { mode: 0o700 }),
    writeFile(worker, "worker", { mode: 0o600 }),
  ]);
  await Promise.all([
    chmod(browserHarness, 0o700),
    ...harnesses.map((harness) => chmod(harness, 0o700)),
    chmod(helper, 0o700),
    chmod(node, 0o700),
  ]);
  return {
    accountCertificateKey: null,
    accountUrl: null,
    browser: null,
    dataDirectory: directory,
    extraCertificateAuthorities: null,
    hostUrl: null,
    localExecution: {
      dataDirectory: path.join(directory, "runner"),
      nativeFsHelperBinary: helper,
      runnerWorkerPath: worker,
    },
    mode: "test",
    personal: {
      releaseDirectory: path.join(directory, "personal-runtime"),
    },
    portalUrl: null,
    release: {
      id: "com.opensteer.opensteer",
      name: "Opensteer",
      oauth: {
        accountCallback: "com.opensteer.opensteer:/oauth/account-callback",
        application: "desktop",
        clientId: "opensteer-desktop",
        hostCallback: "com.opensteer.opensteer:/oauth/host-callback",
      },
    },
    trial: null,
  };
}

function testRuntimeRelease(
  directory: string,
): NonNullable<LocalRunnerServiceDependencies["runtimeRelease"]> {
  return async () => ({
    agentSkillsDirectory: path.join(directory, "agent-skills"),
    browserHarnessExecutable: path.join(directory, "browser-harness"),
    harnessExecutables: shippedHarnessKindRecord((kind) => path.join(directory, kind)),
    nodeExecutable: path.join(directory, "node"),
  });
}

function testUserEnvironment(directory: string) {
  return {
    async resolve(): Promise<Readonly<Record<string, string>>> {
      return {
        CLAUDE_CONFIG_DIR: path.join(directory, ".claude-custom"),
        CODEX_HOME: path.join(directory, ".codex-custom"),
        HOME: directory,
        PATH: `${path.join(directory, "bin")}:/usr/bin:/bin`,
      };
    },
  };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-keep-awake-runner-"));
  temporaryDirectories.push(directory);
  return directory;
}
