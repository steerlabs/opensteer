#!/usr/bin/env node

import { startDesktopRunnerControl, type DesktopRunnerReady } from "./runtime/desktop-control.js";

import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir, tmpdir, totalmem } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseRunnerConfig, runnerSecretNames, type RunnerConfig } from "@opensteer/config";
import { startedDirectly } from "@opensteer/shared/processControl";
import {
  processSecretsDescriptorVariable,
  readProcessSecrets,
} from "@opensteer/shared/processSecrets";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { ensurePrivateDirectory } from "@opensteer/shared/privateFiles";
import { networkCredentialSecrets, redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import type { EnvironmentId, RunnerId } from "@opensteer/core";
import { RunnerBootIdSchema, type RunnerDescriptor } from "@opensteer/protocol";
import {
  consumeRunnerApplicationConfig,
  parseAgentExecutionConfig,
  type RunnerApplicationConfig,
} from "./app-config.js";
import { loadAgentSkillBundle } from "./skills/agent-skills.js";
import { createHarnessRegistry } from "./harness/harness-registry.js";
import { ProviderModels } from "./harness/provider-models.js";
import { ReconnectingHostConnection, type RunnerAgentsConnection } from "./host/host-connection.js";
import { readWorkspaceDisk } from "./workers/workspace-disk.js";
import { AttachmentCache } from "./attachments/attachment-cache.js";
import {
  FileRunnerIdentityStore,
  RunnerDataDirectoryLock,
  createHostTransport,
  providerContinuationIdentityProjector,
  type HostTransport,
  type RunnerIdentity,
} from "@opensteer/runner-client";
import { prunePluginCache } from "./skills/plugin-cache.js";
import { PluginSyncManager, type PluginSyncPort } from "./skills/plugin-sync.js";
import { cleanupPriorAutomationScripts } from "./agent/script-executor.js";
import { cleanupPriorRunJournals } from "./runtime/run-journal.js";
import { JsonRunnerLogger } from "./runtime/logger.js";
import { setAsideLegacyUploads } from "./folders/brought-files.js";
import { AgentHomeManager, cleanupPriorRunInstructions } from "./folders/agent-home.js";
import { MachineFactsSampler, type MachineFactsSource } from "./machine-facts.js";
import { verifyNodeExecutable } from "./runtime/node-executable.js";
import {
  RunnerRuntime,
  type RunnerLocalActivity,
  type RunnerRuntimeOptions,
} from "./runtime/runtime.js";
import {
  discoverDelegatedCgroupRoot,
  enableExecutionMemory,
  enableRunsMemoryDomain,
  serviceMemory,
  executionCgroupMemoryMaxVariable,
  LinuxExecutionCgroups,
  parsePositiveMemoryLimitBytes,
  runsMemoryMax,
  verifyDelegatedCgroupRoot,
} from "./runtime/execution-cgroup.js";
import { runnerMemoryBytes } from "./runtime/warm-engine-pool.js";
import { ExecutionContainment, type RunnerShutdownProof } from "./runtime/execution-containment.js";
import { RunnerReadinessFile } from "./runtime/readiness-file.js";
import { RunnerStartupCache } from "./runtime/startup-cache.js";
import { describeRunnerDevice } from "./device.js";
import { harnessLaunchValidationHook } from "./shell/machine-access-setup.js";
import { prepareShellModule, type PreparedShellModule } from "./shell/shell-host-key.js";
import {
  prepareIntegrationsModule,
  type PreparedIntegrationsModule,
} from "./computer-apps/prepare.js";
import { prepareMessagingModule, type PreparedMessagingModule } from "./messaging/prepare.js";
import { shutdownSignals } from "@opensteer/shared/processControl";
import { outliveUnheardFailures } from "@opensteer/shared/unheardFailures";
import {
  protocolLogDirectory,
  pruneProtocolLogs,
  signInRenewalsUnderWay,
} from "@opensteer/harness";

import type { PhoneScreenDriver } from "./computer-apps/phone-screen-driver.js";
import { cgroupMemoryKills } from "./runtime/memory-kills.js";
import { shutOffLeftExtraComputers } from "./workers/extra-computers.js";

const RUNTIME_VERSION = "0.0.0";

/**
 * The Opensteer app version this Runner ships in, which the Home lists for the computer and
 * compares when it updates the account's computers together. The Opensteer app states it; a
 * Runner started on its own reports `0.0.0`.
 */
export function runnerRuntimeVersion(environment: NodeJS.ProcessEnv): string {
  const version = environment.OPENSTEER_APP_VERSION?.trim();
  return version && version.length <= 120 ? version : RUNTIME_VERSION;
}

/**
 * What a started Runner brings to its Host connection, and how to stop it.
 *
 * There are exactly two shapes behind this: a computer that runs agents, and a
 * reach-only computer that offers shell, apps, or both. Which
 * one starts is decided once, here, from the configured module list — nothing
 * downstream asks again.
 */
interface StartedRunner {
  readonly agents?: RunnerAgentsConnection;
  readonly integrationsModule?: PreparedIntegrationsModule;
  readonly messagingModule?: PreparedMessagingModule;
  readonly shellModule?: PreparedShellModule;
  close(): Promise<RunnerShutdownProof | undefined>;
}

/**
 * Parses the Runner's configuration and removes every credential from
 * `environment`.
 *
 * A supervisor that starts this Runner hands it its secrets off its
 * environment — `delivered` for the desktop's utility process, which posts
 * them, or the descriptor `OPENSTEER_SECRETS_FD` names for any process started
 * from a command line — because a startup environment stays readable to every
 * process of the same user for this process's whole life. Secrets another
 * distribution still passes as variables are parsed the same way and then
 * removed, so nothing this process later spawns inherits them. The computer
 * use bridge URL goes with them so nothing names the endpoint the token opens.
 */
export function consumeRunnerConfig(
  environment: NodeJS.ProcessEnv,
  delivered?: Readonly<Record<string, string>>,
): RunnerConfig {
  try {
    return parseRunnerConfig(environment, delivered ?? readProcessSecrets(environment));
  } finally {
    for (const name of runnerSecretNames) delete environment[name];
    delete environment.OPENSTEER_RUNNER_ENROLLMENT_TOKEN_FILE;
    delete environment.OPENSTEER_COMPUTER_USE_BRIDGE_URL;
    delete environment[processSecretsDescriptorVariable];
  }
}

export async function runRunnerDaemon(
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  options: {
    /**
     * Hands a supervisor what it may ask of the running daemon: rechecking
     * engines now, reporting power state, or waking the Host connection after
     * sleep/network return. Called once, before the first connection.
     */
    readonly control?: (control: {
      readonly notifySleeping: () => void;
      readonly notifyAwake: () => void;
      readonly recheckEngines: () => void;
      readonly wake: () => void;
      readonly attachMediaStreamPort: (
        stream: number,
        port: import("@opensteer/runner-client").MediaMessagePort,
      ) => void;
    }) => void;
    /**
     * The Runs this Runner is doing work for, each time that changes and once
     * when the daemon starts. A Runner that runs no agents never calls it.
     */
    readonly onStarted?: (ready: DesktopRunnerReady) => void | Promise<void>;
    /** A workspace supervisor can replace this process after a proven shutdown. */
    readonly onUpdate?: () => void;
    readonly onShutdown?: (proof: RunnerShutdownProof) => void | Promise<void>;
    /**
     * Told to stop while the computer's own engine renews a sign-in, which must
     * not be cut short: stopping may take `runnerFinishingSignInMs` longer.
     */
    readonly onFinishingSignIn?: () => void;
    readonly onActivity?: (runs: readonly RunnerLocalActivity[]) => void;
    readonly onConnected?: (identity: {
      readonly environmentId: EnvironmentId | null;
      readonly runnerId: RunnerId;
    }) => void;
    readonly onDisconnected?: () => void;
    /**
     * This computer was removed from its Deployment. The daemon stops rather
     * than reconnecting, so a supervisor hears this once and forgets the slot.
     */
    readonly onRevoked?: () => void;
    /** Opensteer was restored from a backup and waits for this computer's owner to sign in on it. */
    readonly onSignInRequired?: () => void;
    /** Opensteer keeps refusing this computer's saved identity, and never said it was removed. */
    readonly onNotRecognized?: () => void;
    /** Pushed by the Home when a task needs an action physically on this device. */
    readonly browserExit?: {
      control: (control: import("@opensteer/protocol").ExitControl) => void;
      listen: (
        send: ((report: import("@opensteer/protocol").ExitReport) => void) | undefined,
      ) => void;
    };
    /** Credentials the supervisor delivered off the environment. */
    readonly secrets?: Readonly<Record<string, string>>;
    /** Local-stop mode delivered directly by a supervisor (`null` = running, ISO = stopped). */
    readonly agentsStoppedSince?: string | null;
    readonly phoneScreens?: PhoneScreenDriver;
    /** The app this Runner runs inside: the Opensteer desktop app says so; a Runner alone does not. */
    readonly app?: "opensteer";
  } = {},
): Promise<void> {
  const runtimeVersion = runnerRuntimeVersion(environment);
  const config = consumeRunnerConfig(environment, options.secrets);
  const parsedApplicationConfig = consumeRunnerApplicationConfig(environment);
  const agentsStoppedSince =
    options.agentsStoppedSince !== undefined
      ? options.agentsStoppedSince
      : parsedApplicationConfig.agentsStoppedSince;
  const applicationConfig: RunnerApplicationConfig = {
    ...parsedApplicationConfig,
    ...(agentsStoppedSince === undefined ? {} : { agentsStoppedSince }),
  };
  const proveShutdown = options.onShutdown !== undefined;
  const readiness = applicationConfig.readinessPath
    ? new RunnerReadinessFile(applicationConfig.readinessPath)
    : undefined;
  const logger = new JsonRunnerLogger();
  const lock = await RunnerDataDirectoryLock.acquire(config.dataDirectory);
  const shutdown = new AbortController();
  let started: StartedRunner | undefined;
  let connection: ReconnectingHostConnection | undefined;
  let updating = false;
  const externalAbort = () => {
    if (signInRenewalsUnderWay().length > 0) options.onFinishingSignIn?.();
    const stop = () => shutdown.abort(signal?.reason ?? new Error("Runner stopping"));
    if (!connection || shutdown.signal.aborted) {
      stop();
      return;
    }
    // Stay connected for the Home to record a planned stop. Losing the lock
    // below is different and aborts immediately.
    const runtime = started?.agents?.runtime;
    const notice = connection.notifyStopping(updating);
    // We control the deadline for an update. Give the Home the held events
    // and planned-stop notice before interrupting an engine.
    const drain = () => runtime?.drainTerminalJournals();
    void Promise.allSettled([notice, updating ? notice.then(drain, drain) : drain()]).then(stop);
  };
  if (signal?.aborted) externalAbort();
  else signal?.addEventListener("abort", externalAbort, { once: true });
  // Another process reclaimed the lease, so this Runner no longer owns its data
  // directory. Nothing distinguishes that from being told to stop.
  lock.onLost((reason) => shutdown.abort(reason));

  const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const hostTransport = createHostTransport({
    hostOrigin: config.hostUrl,
    mode: config.mode,
  });
  const pluginSync = new PluginSyncManager({
    hostTransport,
    logger,
    requestSync: () => connection?.requestPluginSync(),
    stateDirectory: resolve(config.dataDirectory, "private", "harness-state"),
  });
  let desktopControl: Awaited<ReturnType<typeof startDesktopRunnerControl>> | undefined;
  let stopActivity: (() => void) | undefined;
  let shuttingDown = false;
  // Capture the service-wide fallback before moving into the Runner leaf.
  const memoryKills = cgroupMemoryKills();
  let memory: ReturnType<typeof serviceMemory> | undefined;
  let cgroups: LinuxExecutionCgroups | null = null;
  if (process.platform === "linux") {
    const candidateRoot = discoverDelegatedCgroupRoot({ env: environment });
    if (candidateRoot && verifyDelegatedCgroupRoot(candidateRoot)) {
      // Only a Cloud Computer bounds what its Runs use together. Elsewhere the Runner stays where it started.
      const memoryAccounting =
        isLinuxWorkspace(config, applicationConfig) && enableExecutionMemory(candidateRoot);
      if (memoryAccounting) memory = serviceMemory(candidateRoot);
      const runsMax = memoryAccounting
        ? runsMemoryMax(runnerMemoryBytes(memory?.constrainedMemory(), totalmem()), totalmem())
        : undefined;
      const runsRoot =
        runsMax === undefined ? null : enableRunsMemoryDomain(candidateRoot, runsMax);
      const memoryMaxBytes = parsePositiveMemoryLimitBytes(
        environment[executionCgroupMemoryMaxVariable],
      );
      cgroups = new LinuxExecutionCgroups({
        installation: createHash("sha256")
          .update(config.dataDirectory)
          .digest("base64url")
          .slice(0, 16),
        leafRoot: runsRoot ?? candidateRoot,
        memoryMaxBytes,
        root: candidateRoot,
      });
      logger.info("Linux execution cgroup v2 containment active", {
        memoryAccounting,
        memoryMaxBytes: memoryMaxBytes ?? 0,
        runsMemoryMax: runsRoot ? runsMax : 0,
      });
    } else {
      logger.info(
        "Linux execution cgroup v2 containment inactive; using process-group containment",
      );
    }
  }
  const containment = new ExecutionContainment({
    bootId,
    cgroups,
    dataDirectory: config.dataDirectory,
  });
  let startupCache: RunnerStartupCache | undefined;
  const failures: unknown[] = [];
  const endWithUnheardFailures = outliveUnheardFailures(({ at, ...failure }) =>
    logger.error("A failure nobody waited for", { ...failure, at: at?.join("\n") }),
  );
  try {
    // A losing contender must leave the current owner's readiness intact.
    await readiness?.initialize();
    await setAsideLegacyUploads(join(config.dataDirectory, "brought-files"));
    const identityStore = new FileRunnerIdentityStore({
      dataDirectory: config.dataDirectory,
      environmentless: !config.modules.includes("agents"),
      ...(config.environmentId ? { environmentId: config.environmentId } : {}),
      ...(config.runnerId ? { runnerId: config.runnerId } : {}),
    });
    const provesEarlierBoots =
      proveShutdown || agentsStoppedSince !== undefined || config.modules.includes("agents");
    const [loadedCache, identity, earlierBoots] = await awaitAllSettledOrThrow([
      RunnerStartupCache.load(config.dataDirectory),
      identityStore.loadOrCreate(),
      provesEarlierBoots
        ? containment.reapEarlierBoots().catch(() => "unknown" as const)
        : Promise.resolve("proven" as const),
      cleanupPriorRunJournals(resolve(config.dataDirectory, "private", "harness-state")).catch(
        (error: unknown) => {
          logger.error("Prior Run event journal cleanup failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        },
      ),
    ] as const);
    startupCache = loadedCache;
    if (earlierBoots === "unknown")
      logger.error("An earlier Runner left processes that could not be ended");
    const leftShutOff =
      !provesEarlierBoots ||
      !process.env.PCC_PRIVATE_DIR ||
      (await shutOffLeftExtraComputers(process.env.PCC_PRIVATE_DIR, {
        signal: shutdown.signal,
      }).catch(() => false));
    if (!leftShutOff)
      logger.error("An earlier Runner left an extra computer that could not be shut off");
    const earlierBootsContained = earlierBoots === "proven" && leftShutOff;
    const machineFacts = new MachineFactsSampler({
      platform: process.platform,
      memory,
      ...(isLinuxWorkspace(config, applicationConfig) ? { readWorkspaceDisk } : {}),
    });
    const [startedResult, deviceResult] = await Promise.allSettled([
      config.modules.includes("agents")
        ? startAgentsRunner({
            memoryKills,
            applicationConfig,
            bootId,
            config,
            containment,
            earlierBootsContained,
            environment,
            hostTransport,
            identity,
            logger,
            machineFacts,
            pluginSync,
            proveShutdown,
            signal: shutdown.signal,
            startupCache,
            ...(options.phoneScreens ? { phoneScreens: options.phoneScreens } : {}),
          })
        : startReachOnlyRunner({
            applicationConfig,
            config,
            hostTransport,
            logger,
            ...(options.phoneScreens ? { phoneScreens: options.phoneScreens } : {}),
          }),
      describeRunnerDevice({
        ...(options.app ? { app: options.app } : {}),
        cache: startupCache,
        platform: process.platform,
        runnerKind: config.runnerKind,
      }),
    ]);
    if (startedResult.status === "fulfilled") {
      started = startedResult.value;
    }
    if (startedResult.status === "rejected") throw startedResult.reason;
    if (deviceResult.status === "rejected") throw deviceResult.reason;
    const startedRunner = startedResult.value;
    const device = deviceResult.value;
    connection = new ReconnectingHostConnection({
      ...(agentsStoppedSince === undefined ? {} : { agentsStoppedSince }),
      ...(startedRunner.agents ? { agents: startedRunner.agents } : {}),
      ...(config.browserBridge ? { browserBridge: config.browserBridge } : {}),
      bootId,
      config,
      containment,
      hostTransport,
      updateHeld: () => desktopControl?.held() ?? false,
      sleepsWhenIdle: isLinuxWorkspace(config, applicationConfig),
      ...(device ? { device } : {}),
      identity,
      identityStore,
      ...(startedRunner.integrationsModule
        ? { integrationsModule: startedRunner.integrationsModule }
        : {}),
      logger,
      machineFacts,
      ...(startedRunner.messagingModule ? { messagingModule: startedRunner.messagingModule } : {}),
      onConnected: async (connected) => {
        await readiness?.connected(bootId);
        options.onConnected?.(connected);
      },
      onDisconnected: async () => {
        await readiness?.disconnected();
        options.onDisconnected?.();
      },
      ...(options.onRevoked ? { onRevoked: options.onRevoked } : {}),
      ...(options.onSignInRequired ? { onSignInRequired: options.onSignInRequired } : {}),
      ...(options.onNotRecognized ? { onNotRecognized: options.onNotRecognized } : {}),
      ...(options.browserExit ? { browserExit: options.browserExit } : {}),
      pluginSync,
      runtimeVersion,
      ...(startedRunner.shellModule ? { shellModule: startedRunner.shellModule } : {}),
    });
    const running = connection;
    const runtime = startedRunner.agents?.runtime;
    options.control?.({
      notifySleeping: () => {
        void running.notifySleeping();
      },
      notifyAwake: () => running.notifyAwake(),
      recheckEngines: () => running.recheckEngines(),
      wake: () => running.wake(),
      attachMediaStreamPort: (stream, port) => {
        if (shuttingDown || shutdown.signal.aborted) {
          try {
            port.close?.();
          } catch {
            // Port already closed.
          }
          return;
        }
        running.attachMediaStreamPort(stream, port);
      },
    });
    const onActivity = options.onActivity;
    if (runtime && onActivity) {
      const watched = runtime;
      stopActivity = watched.subscribeLocalActivity(() => onActivity(watched.localActivity()));
      onActivity(watched.localActivity());
    }
    if (options.onStarted) {
      const workspace = isLinuxWorkspace(config, applicationConfig);
      const mayExchange = () =>
        !!options.onUpdate && proveShutdown && !shutdown.signal.aborted && !signal?.aborted;
      desktopControl = await startDesktopRunnerControl(
        (allowBackground = "none") =>
          earlierBootsContained &&
          // What a task left running on a Cloud Computer counts there by what it really uses, like
          // any other program. It sleeps in memory and goes on after the wake.
          running.idleForUpdate(
            workspace || allowBackground === "refused" ? "any" : allowBackground,
          ) &&
          (workspace
            ? runtime?.activeWatchActivationIds().length === 0 &&
              runtime.executionLeaseRunIds().length === 0 &&
              // The computer counts its quiet from the last look that found it busy, and looks
              // every 15 seconds. It never saw a shorter answer, and fell asleep between two.
              runtime.runsQuietMs() >= 30_000 &&
              !runtime.expectsLook()
            : runtime === undefined ||
              (allowBackground === "none"
                ? runtime.canRestart(false)
                : !runtime.hasActiveAuthenticationAttempts() &&
                  !runtime.owesEnds(allowBackground === "refused"))),
        earlierBootsContained,
        workspace,
        workspace
          ? () =>
              runtime !== undefined &&
              runtime.uncontainedThreadCount() === 0 &&
              containment.serviceCgroupOnlyContains(runtime.parkedEngineScopes())
          : undefined,
        () => runtime?.onlyLooked() === true,
        workspace
          ? {
              sleep: () => running.sleep(),
              wake: (slept) => {
                if (slept) runtime?.woke();
                running.wakeFromSleep();
              },
              canUpdate: () =>
                mayExchange() && running.idleForUpdate() && runtime?.canRestart() === true,
              canRestartForUpdate: () =>
                mayExchange() &&
                running.canPlanStop() &&
                !!runtime &&
                !runtime.hasActiveAuthenticationAttempts() &&
                signInRenewalsUnderWay().length === 0,
              update: () => {
                updating = true;
                externalAbort();
              },
            }
          : undefined,
      );
      await options.onStarted(desktopControl.ready);
    }
    await connection.run(shutdown.signal);
  } catch (error) {
    failures.push(error);
  } finally {
    shuttingDown = true;
    signal?.removeEventListener("abort", externalAbort);
    const cleanup = async <T>(work: () => T | Promise<T>): Promise<T | undefined> => {
      try {
        return await work();
      } catch (error) {
        failures.push(error);
        return undefined;
      }
    };
    try {
      await cleanup(() => stopActivity?.());
      await cleanup(() => desktopControl?.close());
      await cleanup(() => connection?.close());
      await cleanup(() => pluginSync.close());
      await cleanup(() => readiness?.disconnected());
    } finally {
      try {
        const proof = await cleanup(() => started?.close());
        await cleanup(() => startupCache?.flush());
        const onShutdown = options.onShutdown;
        if (onShutdown)
          await cleanup(async () => {
            const result = proof ?? (await containment.shutdownProof());
            await onShutdown(result);
            if (updating && (result.termination !== "proven" || result.unconfirmedScopes.length))
              throw new Error("Runner could not confirm its shutdown before the update");
          });
        await cleanup(() => readiness?.settle());
      } finally {
        await cleanup(() => lock.release());
        endWithUnheardFailures();
      }
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Runner encountered multiple errors");
  if (updating) options.onUpdate?.();
}

function isLinuxWorkspace(config: RunnerConfig, application: RunnerApplicationConfig) {
  return (
    application.workspaceMode === "pcc" &&
    (config.runnerKind === "local" || config.managedMain === true) &&
    process.platform === "linux"
  );
}

/**
 * A computer that runs agents: Agent home, harnesses
 * and skills, plus the shell it offers.
 *
 * Shell degrades here rather than stopping the Runner, because a machine that
 * still runs threads is worth having even when nobody can `ssh` to it.
 */
async function startAgentsRunner(input: {
  memoryKills: ReturnType<typeof cgroupMemoryKills>;
  readonly applicationConfig: RunnerApplicationConfig;
  readonly phoneScreens?: PhoneScreenDriver;
  readonly bootId: RunnerDescriptor["bootId"];
  readonly config: RunnerConfig;
  readonly containment: ExecutionContainment;
  readonly earlierBootsContained: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly hostTransport: HostTransport;
  readonly identity: RunnerIdentity;
  readonly logger: JsonRunnerLogger;
  readonly machineFacts: MachineFactsSource;
  readonly pluginSync: PluginSyncPort;
  readonly proveShutdown: boolean;
  readonly signal: AbortSignal;
  readonly startupCache: RunnerStartupCache;
}): Promise<StartedRunner> {
  const {
    applicationConfig,
    bootId,
    config,
    containment,
    environment,
    hostTransport,
    identity,
    logger,
    machineFacts,
    pluginSync,
    startupCache,
  } = input;
  // Execution assigns a work location once, preserving it through module changes.
  const environmentId = identity.environmentId;
  if (!environmentId) {
    throw new Error("This Runner's saved identity has no work location");
  }
  const execution = parseAgentExecutionConfig(environment);
  const privateStateDirectory = resolve(config.dataDirectory, "private", "harness-state");
  const attachmentBase = join(homedir(), ".cache", "opensteer", "runner-attachments");

  const waveResults = await Promise.allSettled([
    (async () => {
      const before = await startupCache.executableFingerprint(config.nodeExecutable);
      if (startupCache.isNodeFingerprintVerified(before)) return;
      await verifyNodeExecutable(config.nodeExecutable, { environment });
      if (before !== undefined) {
        await startupCache.recordNodeVerified(config.nodeExecutable, before);
      }
    })(),
    config.modules.includes("shell")
      ? prepareShellModule({
          dataDirectory: config.dataDirectory,
          helperBinary: applicationConfig.nativeFsHelperBinary,
        }).catch((error: unknown) => {
          logger.error("This machine cannot offer shell access", {
            error: error instanceof Error ? error.message : "Shell host-key setup failed",
          });
          return undefined;
        })
      : Promise.resolve(undefined),
    config.modules.includes("integrations")
      ? prepareIntegrationsModule({
          helperBinary: applicationConfig.nativeFsHelperBinary,
          hostTransport,
          ...(config.computerUseBridge ? { computerUseBridge: config.computerUseBridge } : {}),
          dataDirectory: config.dataDirectory,
          platform: process.platform,
          ...(input.phoneScreens ? { phoneScreens: input.phoneScreens } : {}),
        })
      : Promise.resolve(undefined),
    (async () => {
      await ensurePrivateDirectory(attachmentBase);
      const [privateRoot, realAttachmentBase, realTmp] = await Promise.all([
        realpath(config.dataDirectory),
        realpath(attachmentBase),
        realpath(tmpdir()),
      ]);
      const cacheRoot = join(
        realAttachmentBase,
        createHash("sha256").update(privateRoot).digest("hex"),
      );
      const overlaps = (parent: string, child: string) => {
        const rel = relative(parent, child);
        return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
      };
      const excludedRoots = [privateRoot, realTmp];
      if (excludedRoots.some((root) => overlaps(root, cacheRoot) || overlaps(cacheRoot, root))) {
        throw new Error("Runner attachment cache must be outside private and temporary roots");
      }
      const cache = new AttachmentCache({
        root: cacheRoot,
        hostTransport,
      });
      await cache.reset();
      return cache;
    })(),
    loadAgentSkillBundle(execution.agentSkillsDirectory),
    prunePluginCache(privateStateDirectory),
    ...(input.earlierBootsContained
      ? [
          cleanupPriorAutomationScripts(privateStateDirectory),
          cleanupPriorRunInstructions(config.dataDirectory),
        ]
      : []),
  ] as const);
  const integrationsSettled = waveResults[2];
  const integrationsModule =
    integrationsSettled.status === "fulfilled" ? integrationsSettled.value : undefined;
  const firstFailure = waveResults.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (firstFailure) {
    await Promise.resolve(integrationsModule?.close?.()).catch(() => undefined);
    throw firstFailure.reason;
  }
  const shellModule = (waveResults[1] as PromiseFulfilledResult<PreparedShellModule | undefined>)
    .value;
  const attachmentCache = (waveResults[3] as PromiseFulfilledResult<AttachmentCache>).value;
  const agentSkills = (
    waveResults[4] as PromiseFulfilledResult<Awaited<ReturnType<typeof loadAgentSkillBundle>>>
  ).value;
  let messagingModule: PreparedMessagingModule | undefined;
  let pruning: Promise<void> | undefined;
  let pluginPruner: ReturnType<typeof setInterval> | undefined;
  try {
    messagingModule =
      !applicationConfig.agentsStoppedSince && config.modules.includes("messaging")
        ? prepareMessagingModule({
            bridge: config.computerUseBridge,
            dataDirectory: config.dataDirectory,
            platform: process.platform,
          })
        : undefined;
    // A reconnect can change the private data directory. Keep the user's files in place.
    const workspaceParent = isLinuxWorkspace(config, applicationConfig)
      ? join(homedir(), "projects")
      : config.dataDirectory;
    const agentHome = new AgentHomeManager(identity.runnerId, workspaceParent);
    const pruneLogs = () =>
      void pruneProtocolLogs(protocolLogDirectory(config.dataDirectory)).catch((error: unknown) =>
        logger.error("Engine log pruning failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    pruneLogs();
    pluginPruner = setInterval(
      () => {
        pruneLogs();
        pruning = prunePluginCache(privateStateDirectory).catch((error: unknown) =>
          logger.error("Plugin cache pruning failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      },
      24 * 60 * 60 * 1000,
    );
    pluginPruner.unref();
    const runtime = new RunnerRuntime({
      runnerId: identity.runnerId,
      providerModels: await ProviderModels.open(
        resolve(config.dataDirectory, "runtime-cache", "models"),
      ),
      agentSkills,
      attachmentCache,
      browserHarnessExecutable: execution.browserHarnessExecutable,
      bootId,
      containment,
      earlierBootsContained: input.earlierBootsContained,
      dataDirectory: config.dataDirectory,
      deploymentShape: config.deploymentShape,
      environmentId,
      harnesses: createHarnessRegistry(
        execution.harnessExecutables,
        {
          nodeExecutable: config.nodeExecutable,
          runtimeCacheDirectory: resolve(config.dataDirectory, "runtime-cache"),
          cloudComputer: isLinuxWorkspace(config, applicationConfig),
        },
        logger,
        { versionCache: startupCache, pcc: isLinuxWorkspace(config, applicationConfig) },
      ),
      hostTransport,
      pluginSync,
      logger,
      machineFacts,
      ...(input.memoryKills ? { memoryKills: input.memoryKills } : {}),
      cloudComputer: isLinuxWorkspace(config, applicationConfig),
      maxConcurrentTriggerPrograms: config.maxConcurrentTriggerPrograms,
      machineAccess: machineAccessRuntimeOptions(applicationConfig.nativeFsHelperBinary),
      mode: config.mode,
      nativeFsHelperBinary: applicationConfig.nativeFsHelperBinary,
      nodeExecutable: config.nodeExecutable,
      privateStateDirectory,
      projectContinuationIdentity: providerContinuationIdentityProjector(identity.privateKey),
      storesOutliveKey: isLinuxWorkspace(config, applicationConfig),
      // Nobody sits at a Cloud Computer to update its tools.
      automaticEngineUpdates: isLinuxWorkspace(config, applicationConfig),
      agentHome,
    });
    const sweep = () =>
      void runtime.replyFolders?.sweep(config.runnerKind === "main").catch(() => {});
    sweep();
    const replyTimer = setInterval(sweep, 60 * 60 * 1000);
    replyTimer.unref();
    const startedMessaging = messagingModule;
    const startedPruner = pluginPruner;
    return {
      agents: {
        earlierBootsContained: input.earlierBootsContained,
        runtime,
        runFileOptions: {
          dataDirectory: config.dataDirectory,
          helperBinary: applicationConfig.nativeFsHelperBinary,
        },
      },
      close: async () => {
        clearInterval(startedPruner);
        clearInterval(replyTimer);
        await pruning;
        let proof: RunnerShutdownProof | undefined;
        try {
          await startedMessaging?.module.close();
        } finally {
          try {
            await integrationsModule?.close?.();
          } finally {
            proof = await runtime.close(input.proveShutdown);
          }
        }
        return proof;
      },
      ...(integrationsModule ? { integrationsModule } : {}),
      ...(startedMessaging ? { messagingModule: startedMessaging } : {}),
      ...(shellModule ? { shellModule } : {}),
    };
  } catch (error) {
    if (pluginPruner) clearInterval(pluginPruner);
    await pruning;
    await Promise.resolve(messagingModule?.module.close()).catch(() => undefined);
    await Promise.resolve(integrationsModule?.close?.()).catch(() => undefined);
    throw error;
  }
}

/**
 * Awaits every started startup operation to settlement before throwing the first
 * failure, so sibling cleanup tasks never continue after the data directory lock
 * is released.
 */
async function awaitAllSettledOrThrow<const T extends readonly Promise<unknown>[]>(
  promises: T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.allSettled(promises);
  const rejected = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (rejected) throw rejected.reason;
  return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as {
    [K in keyof T]: Awaited<T[K]>;
  };
}

/**
 * A reach-only computer has only the auxiliary modules its platform can
 * actually serve. Nothing else starts — no Agent home,
 * harnesses or skills.
 *
 * Preparation cannot degrade every requested module away: that Runner would
 * connect and do nothing at all.
 */
async function startReachOnlyRunner(input: {
  readonly applicationConfig: RunnerApplicationConfig;
  readonly phoneScreens?: PhoneScreenDriver;
  readonly config: RunnerConfig;
  readonly hostTransport: HostTransport;
  readonly logger: JsonRunnerLogger;
}): Promise<StartedRunner> {
  const shellModule = input.config.modules.includes("shell")
    ? await prepareShellModule({
        dataDirectory: input.config.dataDirectory,
        helperBinary: input.applicationConfig.nativeFsHelperBinary,
      }).catch((error: unknown) => {
        input.logger.error("This machine cannot offer shell access", {
          error: error instanceof Error ? error.message : "Shell host-key setup failed",
        });
        return undefined;
      })
    : undefined;
  const integrationsModule = input.config.modules.includes("integrations")
    ? await prepareIntegrationsModule({
        helperBinary: input.applicationConfig.nativeFsHelperBinary,
        hostTransport: input.hostTransport,
        ...(input.config.computerUseBridge
          ? { computerUseBridge: input.config.computerUseBridge }
          : {}),
        dataDirectory: input.config.dataDirectory,
        platform: process.platform,
        ...(input.phoneScreens ? { phoneScreens: input.phoneScreens } : {}),
      })
    : undefined;
  const messagingModule =
    !input.applicationConfig.agentsStoppedSince && input.config.modules.includes("messaging")
      ? prepareMessagingModule({
          bridge: input.config.computerUseBridge,
          dataDirectory: input.config.dataDirectory,
          platform: process.platform,
        })
      : undefined;
  if (!shellModule && !integrationsModule && !input.config.browserBridge) {
    throw new Error(
      "This computer runs no agents and cannot offer a browser, shell access or apps on this platform",
    );
  }
  return {
    close: async () => {
      await messagingModule?.module.close();
      await integrationsModule?.close?.();
    },
    ...(integrationsModule ? { integrationsModule } : {}),
    ...(messagingModule ? { messagingModule } : {}),
    ...(shellModule ? { shellModule } : {}),
  };
}

/**
 * Machine access as this program runs it. Setup validates its own launch
 * surface before a Run may use it, and the probe is the same on every Runner
 * kind (v3.2), so production names the hook here rather than leaving Runners
 * whose harness is sandboxed with a prerequisite nothing can satisfy. Only the
 * test harness substitutes another hook.
 */
export function machineAccessRuntimeOptions(
  helperBinary: string,
): NonNullable<RunnerRuntimeOptions["machineAccess"]> {
  return {
    helperBinary,
    validationHook: harnessLaunchValidationHook,
  };
}

/** What the receipt says from a stop during a renewal of a sign-in until the proof replaces it. */
export const runnerFinishingSignInReceipt = "finishing-sign-in";

/**
 * The supervisor can retire a Linux device only after the Home has revoked
 * this identity and the Runner has accounted for work from every boot. The
 * ordinary control and shutdown receipts keep their existing wire shapes.
 */
export function runnerReceiptHandlers(receipt: string, removalReceipt?: string) {
  let revoked = false;
  let started = false;
  let earlierBootsContained = false;
  let finishingSignIn: Promise<unknown> | undefined;
  return {
    onFinishingSignIn() {
      finishingSignIn = replacePrivateFileAtomically(receipt, runnerFinishingSignInReceipt).catch(
        () => undefined,
      );
    },
    get started() {
      return started;
    },
    async onStarted(ready: DesktopRunnerReady) {
      earlierBootsContained = ready.earlierBootsContained;
      await replacePrivateFileAtomically(receipt, JSON.stringify(ready));
      started = true;
    },
    onRevoked() {
      revoked = true;
    },
    async onShutdown(proof: RunnerShutdownProof) {
      // The proof is what has to be left there in the end.
      await finishingSignIn;
      await replacePrivateFileAtomically(receipt, JSON.stringify(proof));
      if (
        removalReceipt &&
        revoked &&
        earlierBootsContained &&
        proof.termination === "proven" &&
        !proof.unconfirmedScopes.length
      )
        await replacePrivateFileAtomically(removalReceipt, proof.bootId);
    },
  };
}

async function main(): Promise<void> {
  const shutdown = new AbortController();
  const receipt = process.env.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT;
  const removalReceipt =
    process.platform === "linux" &&
    process.env.OPENSTEER_RUNNER_WORKSPACE_MODE === "pcc" &&
    (process.env.OPENSTEER_RUNNER_KIND === "local" ||
      (process.env.OPENSTEER_RUNNER_KIND === "main" &&
        process.env.OPENSTEER_RUNNER_MANAGED_MAIN === "true"))
      ? process.env.OPENSTEER_RUNNER_REMOVAL_RECEIPT
      : undefined;
  delete process.env.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT;
  delete process.env.OPENSTEER_RUNNER_REMOVAL_RECEIPT;
  let receivedSignal: NodeJS.Signals | undefined;
  const stop = (name: NodeJS.Signals): void => {
    if (receivedSignal) {
      process.stderr.write("Opensteer Runner received a second shutdown signal; exiting now\n");
      process.exit(1);
    }
    receivedSignal = name;
    if (receipt)
      void readFile(receipt, "utf8")
        .catch(() => null)
        .then((request) =>
          shutdown.abort(
            new Error(request === "restarting" ? "device-restarting" : `Received ${name}`),
          ),
        );
    else shutdown.abort(new Error(`Received ${name}`));
  };
  const handlers = shutdownSignals.map((name) => [name, () => stop(name)] as const);
  for (const [name, handler] of handlers) process.on(name, handler);
  const hooks = receipt ? runnerReceiptHandlers(receipt, removalReceipt) : undefined;
  try {
    await runRunnerDaemon(
      process.env,
      shutdown.signal,
      hooks
        ? {
            ...hooks,
            // Only the workspace service understands this successful exit. It
            // selects the approved release after this process has gone.
            onUpdate: () => {
              process.exitCode = 75;
            },
          }
        : {},
    );
  } catch (error) {
    // Only a local startup failure. A Home outage cannot trigger rollback.
    if (removalReceipt && hooks && !hooks.started && !receivedSignal) process.exitCode = 76;
    throw error;
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler);
  }
  if (
    receivedSignal === "SIGTERM" &&
    process.exitCode === undefined &&
    (process.platform === "linux" || process.platform === "darwin")
  ) {
    // Work has drained, any requested proof is on disk and the lock is released.
    // An aborted catalog fetch can still hold a socket or a native DNS lookup.
    // Even process.exit() waits for Node's worker pool. If Node doesn't exit on
    // its own, let the original signal take effect. Preserve the update exit code.
    setTimeout(() => process.kill(process.pid, "SIGTERM"), 100).unref();
  }
}

if (startedDirectly(import.meta.url)) {
  main().catch((error: unknown) => {
    process.exitCode ??= 1;
    const secrets = networkCredentialSecrets(process.env);
    const message = error instanceof Error ? error.message : "Runner failed";
    process.stderr.write(
      `${JSON.stringify({
        error: redactNetworkCredentials(message, secrets)
          .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
          .replace(/os_secret_[A-Za-z0-9_-]+/g, "os_secret_[redacted]")
          .slice(0, 2_000),
        level: "fatal",
        service: "opensteer-runner",
        timestamp: new Date().toISOString(),
      })}\n`,
    );
  });
}
