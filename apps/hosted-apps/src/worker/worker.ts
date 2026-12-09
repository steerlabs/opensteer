import {
  normalizePortableStartCommand,
  type HostedAppDeployId,
  type HostedAppId,
} from "@opensteer/control-plane-protocol";
import { appArchiveSha256 } from "@opensteer/shared/appArchive";
import { randomUUID } from "node:crypto";
import type { HostedAppBuilder } from "../builder/builder.js";
import type { HostedAppsEvent, HostedAppsEventBus } from "../database/connection.js";
import {
  deployLeaseTtlMs,
  type ClaimedDeployJob,
  type HostedAppsStore,
} from "../database/store.js";
import type { PublishedAppRow } from "../database/tables.js";
import {
  HostedAppDeployError,
  hostedAppFlyName,
  type HostedAppRuntime,
} from "../runtime/fly-runtime.js";
import type { ObjectStorage } from "../storage/object-storage.js";

const leaseHeartbeatMs = Math.floor(deployLeaseTtlMs / 4);
const defaultPollMs = 5_000;
const defaultReconcileMs = 15 * 60 * 1_000;
const orphanGraceMs = 5 * 60 * 1_000;
const failureLogTailBytes = 1_500;

export interface HostedAppsWorkerOptions {
  readonly store: HostedAppsStore;
  readonly storage: ObjectStorage;
  readonly builder: HostedAppBuilder;
  readonly runtime: HostedAppRuntime;
  readonly eventBus?: HostedAppsEventBus;
  readonly maxConcurrentBuilds?: number;
  readonly pollIntervalMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly workerId?: string;
  readonly now?: () => Date;
}

/**
 * Durable async build & lifecycle worker + self-healing reconciler:
 * - Pulls queued server deploys with bounded concurrency (`FOR UPDATE SKIP LOCKED`).
 * - Listens on Postgres `NOTIFY` for prompt wakeup and deploy cancellation.
 * - Tears down failed first deploys immediately after capturing logs into Postgres.
 * - Cleans up `deleting` apps (Fly + R2 + DB row) without ever blocking with 409.
 * - Runs a periodic reconciler: expired leases, 7d unshared teardown, 30d idle archive,
 *   and Fly org-level orphan sweep so no VM or volume ever leaks billing.
 */
export class HostedAppsWorker {
  readonly #store: HostedAppsStore;
  readonly #storage: ObjectStorage;
  readonly #builder: HostedAppBuilder;
  readonly #runtime: HostedAppRuntime;
  readonly #eventBus: HostedAppsEventBus | undefined;
  readonly #maxConcurrentBuilds: number;
  readonly #pollIntervalMs: number;
  readonly #reconcileIntervalMs: number;
  readonly #workerId: string;
  readonly #now: () => Date;

  readonly #activeDeploys = new Map<
    HostedAppDeployId,
    {
      readonly hostedAppId: HostedAppId;
      readonly abort: AbortController;
      readonly promise: Promise<void>;
    }
  >();
  readonly #closing = new AbortController();
  #unsubscribe: (() => void) | null = null;
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #reconcileTimer: ReturnType<typeof setInterval> | null = null;
  #pumpPromise: Promise<void> | null = null;
  #pumpAgain = false;

  constructor(options: HostedAppsWorkerOptions) {
    this.#store = options.store;
    this.#storage = options.storage;
    this.#builder = options.builder;
    this.#runtime = options.runtime;
    this.#eventBus = options.eventBus;
    this.#maxConcurrentBuilds = options.maxConcurrentBuilds ?? 4;
    this.#pollIntervalMs = options.pollIntervalMs ?? defaultPollMs;
    this.#reconcileIntervalMs = options.reconcileIntervalMs ?? defaultReconcileMs;
    this.#workerId = options.workerId ?? `worker_${randomUUID().slice(0, 8)}`;
    this.#now = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.#eventBus && !this.#unsubscribe) {
      this.#unsubscribe = this.#eventBus.subscribe((event) => this.#onEvent(event));
    }
    if (!this.#pollTimer) {
      this.#pollTimer = setInterval(() => {
        void this.pump().catch(console.error);
      }, this.#pollIntervalMs);
      this.#pollTimer.unref();
    }
    if (!this.#reconcileTimer) {
      this.#reconcileTimer = setInterval(() => {
        void this.reconcileOnce().catch(() => undefined);
      }, this.#reconcileIntervalMs);
      this.#reconcileTimer.unref();
    }
    void this.pump().catch(console.error);
  }

  async close(): Promise<void> {
    this.#closing.abort();
    if (this.#unsubscribe) {
      this.#unsubscribe();
      this.#unsubscribe = null;
    }
    if (this.#pollTimer) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }
    if (this.#reconcileTimer) {
      clearInterval(this.#reconcileTimer);
      this.#reconcileTimer = null;
    }
    for (const active of this.#activeDeploys.values()) {
      active.abort.abort();
    }
    if (this.#pumpPromise) {
      await this.#pumpPromise.catch(() => undefined);
    }
    await this.idle();
  }

  async idle(): Promise<void> {
    if (this.#pumpPromise) {
      await this.#pumpPromise.catch(() => undefined);
    }
    while (this.#activeDeploys.size > 0) {
      await Promise.allSettled([...this.#activeDeploys.values()].map((a) => a.promise));
      if (this.#pumpPromise) {
        await this.#pumpPromise.catch(() => undefined);
      }
    }
  }

  /** Claims queued deploys up to `maxConcurrentBuilds` and drains any pending deletions. */
  async pump(): Promise<void> {
    if (this.#closing.signal.aborted) return;
    if (this.#pumpPromise) {
      this.#pumpAgain = true;
      return this.#pumpPromise;
    }
    this.#pumpPromise = (async () => {
      try {
        while (
          !this.#closing.signal.aborted &&
          this.#activeDeploys.size < this.#maxConcurrentBuilds
        ) {
          const job = await this.#store.claimNextQueuedDeploy(this.#workerId);
          if (!job) break;
          this.#launchDeploy(job);
        }
        if (!this.#closing.signal.aborted) {
          await this.drainDeletions();
        }
      } catch {
        if (!this.#closing.signal.aborted) throw new Error("Worker pump failed");
      } finally {
        this.#pumpPromise = null;
        if (this.#pumpAgain && !this.#closing.signal.aborted) {
          this.#pumpAgain = false;
          void this.pump().catch(() => undefined);
        }
      }
    })();
    return this.#pumpPromise;
  }

  /** Tears down any `deleting` apps whose active deploys have stopped. */
  async drainDeletions(): Promise<void> {
    const deleting = await this.#store.listDeletingApps();
    for (const app of deleting) {
      if (this.#closing.signal.aborted) return;
      // Abort any local active deploy for this app first.
      for (const active of this.#activeDeploys.values()) {
        if (active.hostedAppId === app.id) active.abort.abort();
      }
      if (await this.#store.hasPendingDeployCleanup(app.id)) continue;
      try {
        if (app.flyAppName) {
          await this.#runtime.destroy({
            runtimeAppName: app.flyAppName,
            runtimeMachineId: app.flyMachineId,
            runtimeVolumeId: app.flyVolumeId,
          });
        }
        await this.#storage.deletePrefix(`static/${app.id}/`);
        await this.#storage.deletePrefix(`archives/${app.id}/`);
        await this.#storage.deletePrefix(`uploads/${app.id}/`);
        await this.#store.deleteAppRow(app.id);
      } catch {
        // Retry on next pump / reconcile cycle.
      }
    }
  }

  /**
   * Single idempotent reconciliation pass (safe to run periodically and in tests):
   * 1. Reclaim expired deploy leases (dead workers).
   * 2. Tear down Fly VMs for unshared ("Only you") server apps past `unsharedGraceDays`.
   * 3. Archive & tear down Fly VMs for idle shared server apps past `idleArchiveDays`.
   * 4. Drain stuck `deleting` apps.
   * 5. Org-level Fly orphan sweep (destroy any `os-app-*` Fly app with no DB reference).
   */
  async reconcileOnce(): Promise<{
    readonly reclaimedDeploys: number;
    readonly tornDownUnshared: number;
    readonly archivedIdle: number;
    readonly sweptOrphans: number;
  }> {
    const reclaimed = await this.#store.reclaimExpiredDeployLeases();

    const destroyRuntime = async (app: PublishedAppRow) => {
      if (!app.flyAppName) return;
      if (app.persistentData && app.flyVolumeId) {
        if (app.flyMachineId) {
          await this.#runtime.destroyMachine(app.flyAppName, app.flyMachineId);
        }
        return;
      }
      await this.#runtime.destroy({
        runtimeAppName: app.flyAppName,
        runtimeMachineId: app.flyMachineId,
        runtimeVolumeId: app.flyVolumeId,
      });
    };
    const archive = (app: PublishedAppRow) => this.#store.archiveRuntime(app, destroyRuntime);
    for (const id of await this.#store.listUnavailableRuntimes()) {
      await this.#store.retireUnavailableRuntime(id, destroyRuntime).catch(console.error);
    }
    let tornDownUnshared = 0;
    for (const app of await this.#store.listUnsharedServerAppsDueForTeardown()) {
      if (
        await archive(app).catch((error) => {
          console.error(error);
          return false;
        })
      )
        tornDownUnshared += 1;
    }

    let archivedIdle = 0;
    for (const app of await this.#store.listIdleServerAppsDueForArchive()) {
      if (
        await archive(app).catch((error) => {
          console.error(error);
          return false;
        })
      )
        archivedIdle += 1;
    }

    await this.drainDeletions();

    for (const deployId of await this.#store.listRetiredFlyDeploys()) {
      await this.retireDeployRuntime(deployId).catch(console.error);
    }

    for (const artifact of await this.#store.listRetiredArtifacts()) {
      try {
        if (artifact.archiveKey) await this.#storage.delete(artifact.archiveKey);
        if (artifact.staticPrefix) await this.#storage.deletePrefix(artifact.staticPrefix);
        await this.#store.clearRetiredArtifacts(artifact.id);
      } catch (error) {
        console.error(error);
      }
    }

    let sweptOrphans = 0;
    if (this.#runtime.listApps) {
      const flyApps = await this.#runtime.listApps();
      const referenced = await this.#store.listReferencedFlyAppNames();
      const cutoff = this.#now().getTime() - orphanGraceMs;
      for (const flyApp of flyApps) {
        if (referenced.has(flyApp.appName)) continue;
        if (flyApp.createdAt && flyApp.createdAt.getTime() > cutoff) continue;
        await this.#runtime
          .destroy({
            runtimeAppName: flyApp.appName,
            runtimeMachineId: null,
            runtimeVolumeId: null,
          })
          .then(() => {
            sweptOrphans += 1;
          })
          .catch(() => undefined);
      }
    }

    return {
      reclaimedDeploys: reclaimed.length,
      tornDownUnshared,
      archivedIdle,
      sweptOrphans,
    };
  }

  #onEvent(event: HostedAppsEvent): void {
    if (event.type === "deploy.queued" || event.type === "app.deleting") {
      void this.pump().catch(console.error);
      return;
    }
    if (event.type === "deploy.cancelled") {
      const active = this.#activeDeploys.get(event.deployId);
      if (active) active.abort.abort();
    }
  }

  async retireDeployRuntime(deployId: HostedAppDeployId): Promise<void> {
    await this.#store.retireDeployRuntime(deployId, async (app, machine, volume) => {
      if (machine) await this.#runtime.destroyMachine(app, machine);
      if (volume) await this.#runtime.destroyVolume(app, volume);
    });
  }

  #launchDeploy(job: ClaimedDeployJob): void {
    const abort = new AbortController();
    const promise = this.#runServerDeploy(job, abort)
      .catch(() => undefined)
      .finally(() => {
        this.#activeDeploys.delete(job.deploy.id);
        void this.pump().catch(console.error);
      });
    this.#activeDeploys.set(job.deploy.id, {
      hostedAppId: job.app.id,
      abort,
      promise,
    });
  }

  async #runServerDeploy(job: ClaimedDeployJob, abort: AbortController): Promise<void> {
    const { deploy, app } = job;
    const onClosing = () => abort.abort();
    this.#closing.signal.addEventListener("abort", onClosing, { once: true });

    let cancelledByUser = false;
    const heartbeat = setInterval(() => {
      void this.#store
        .renewDeployLease(deploy.id, this.#workerId)
        .then((res) => {
          if (!res.held || res.cancelRequested) {
            if (res.cancelRequested) cancelledByUser = true;
            abort.abort();
          }
        })
        .catch(() => undefined);
    }, leaseHeartbeatMs);
    heartbeat.unref();

    let stage: "building" | "starting" | "checking" = "building";
    let buildLogs = "";
    const replacingMachine =
      app.flyMachineId !== null && Boolean(app.flyVolumeId) !== deploy.persistentData;
    let provisionedAppName = app.flyAppName;
    let provisionedMachineId = replacingMachine ? null : app.flyMachineId;
    let provisionedVolumeId = replacingMachine ? null : app.flyVolumeId;
    const recordProvisioned = async () => {
      const resources = {
        flyAppName: provisionedAppName,
        flyMachineId: provisionedMachineId,
        flyVolumeId: provisionedVolumeId,
      };
      const saved = replacingMachine
        ? await this.#store.recordFlyReplacement(deploy.id, this.#workerId, resources)
        : await this.#store.recordFlyResources(app.id, deploy.id, this.#workerId, resources);
      if (!saved) throw new Error("Deploy lease expired");
    };

    const cleanupProvisionedIfFirstDeploy = async (): Promise<boolean> => {
      if (app.flyMachineId || !provisionedAppName) return false;
      try {
        // A failed republish must remove its failed machine while leaving the previous volume.
        if (app.flyVolumeId) {
          if (provisionedMachineId) {
            await this.#runtime.destroyMachine(provisionedAppName, provisionedMachineId);
            provisionedMachineId = null;
            provisionedVolumeId = app.flyVolumeId;
            await recordProvisioned();
          }
          return false;
        }
        await this.#runtime.destroy({
          runtimeAppName: provisionedAppName,
          runtimeMachineId: provisionedMachineId,
          runtimeVolumeId: provisionedVolumeId,
        });
      } catch (error) {
        console.error(error);
        return false;
      }
      provisionedAppName = null;
      provisionedMachineId = null;
      provisionedVolumeId = null;
      return true;
    };

    try {
      abort.signal.throwIfAborted();
      if (!deploy.archiveKey || !deploy.startCommand) {
        throw new Error("Server deploy is missing source archive or start command.");
      }

      const startCommand = normalizePortableStartCommand(deploy.startCommand);
      const reuseLiveImage = Boolean(
        app.liveImageRef &&
        app.liveSha256 === deploy.sourceSha256 &&
        app.liveStartCommand === startCommand &&
        app.flyAppName,
      );

      let imageRef: string;
      if (reuseLiveImage && app.liveImageRef) {
        imageRef = app.liveImageRef;
      } else {
        const archiveObj = await this.#storage.get(deploy.archiveKey, { signal: abort.signal });
        if (!archiveObj) {
          throw new Error("Uploaded source archive could not be found.");
        }
        // A deploy builds exactly the archive it names, never other bytes put in its place.
        if (appArchiveSha256(archiveObj.body) !== deploy.sourceSha256) {
          throw new Error("The uploaded archive does not match the version this publish names.");
        }
        // Record the desired resource before the first external call. Fly requires an
        // app to exist before BuildKit can push its image into the app's repository.
        let registryToken: string | undefined;
        if (this.#runtime.prepareBuild) {
          provisionedAppName = app.flyAppName ?? hostedAppFlyName(app.appKey);
          await recordProvisioned();
          const prepared = await this.#runtime.prepareBuild(app.appKey, abort.signal);
          registryToken = prepared.registryToken;
        }
        const built = await this.#builder.build({
          hostedAppId: app.id,
          deployId: deploy.id,
          appKey: app.appKey,
          sourceSha256: deploy.sourceSha256,
          archive: archiveObj.body,
          startCommand,
          ...(registryToken ? { registryToken } : {}),
          signal: abort.signal,
        });
        imageRef = built.imageRef;
        buildLogs = built.logs;
      }

      stage = "starting";
      const stageOk = await this.#store.setDeployStage(deploy.id, this.#workerId, stage);
      if (!stageOk) {
        cancelledByUser = true;
        abort.abort();
        throw new Error("Cancelled");
      }

      const deployed = await this.#runtime.deploy({
        hostedAppId: app.id,
        appKey: app.appKey,
        imageRef,
        startCommand,
        edgeSecret: job.edgeSecret,
        env: job.env,
        persistentData: deploy.persistentData,
        existingRuntimeAppName: provisionedAppName,
        existingMachineId: app.flyMachineId,
        existingVolumeId: app.flyVolumeId,
        rollback:
          app.liveImageRef && app.flyMachineId
            ? {
                imageRef: app.liveImageRef,
                env: job.liveEnv,
                persistentData: app.persistentData,
              }
            : null,
        signal: abort.signal,
        onResourcesProvisioned: async (res) => {
          provisionedAppName = res.runtimeAppName;
          provisionedMachineId = res.runtimeMachineId ?? provisionedMachineId;
          provisionedVolumeId = res.runtimeVolumeId ?? provisionedVolumeId;
          await recordProvisioned();
        },
        onStage: async (next) => {
          stage = next;
          const ok = await this.#store.setDeployStage(deploy.id, this.#workerId, next);
          if (!ok) {
            cancelledByUser = true;
            abort.abort();
            throw new Error("Cancelled");
          }
        },
      });

      const committed = await this.#store.markServerDeploySucceeded({
        deployId: deploy.id,
        workerId: this.#workerId,
        hostedAppId: app.id,
        sourceVersion: deploy.sourceVersion,
        sourceSha256: deploy.sourceSha256,
        startCommand,
        persistentData: deploy.persistentData,
        env: job.env,
        imageRef,
        flyAppName: deployed.runtimeAppName,
        flyMachineId: deployed.runtimeMachineId,
        flyVolumeId: deployed.runtimeVolumeId,
        flyUpstreamUrl: deployed.upstreamUrl,
        buildLogs,
      });

      if (!committed) {
        // Cancellation can win after the candidate answers. Restore the live image before
        // settling, while this deploy still owns the runtime.
        const lease = await this.#store.renewDeployLease(deploy.id, this.#workerId);
        if (!lease.held) return;
        cancelledByUser = true;
        await deployed.restorePrevious?.();
        throw new Error("Cancelled");
      }
    } catch (error) {
      const lease = await this.#store.renewDeployLease(deploy.id, this.#workerId).catch(() => null);
      if (!lease?.held) return;
      const liveLost = error instanceof HostedAppDeployError && error.liveLost;
      const isCancelled =
        cancelledByUser ||
        lease.cancelRequested ||
        (abort.signal.aborted && !this.#closing.signal.aborted);

      if (isCancelled && !liveLost) {
        const cleared = await cleanupProvisionedIfFirstDeploy();
        await this.#store
          .markServerDeployCancelled({
            deployId: deploy.id,
            hostedAppId: app.id,
            workerId: this.#workerId,
            clearedFlyResources: cleared,
            removeAppIfNeverLive: lease.removeIfNeverLive,
          })
          .catch(() => undefined);
        return;
      }

      if (this.#closing.signal.aborted) {
        return;
      }

      const failedStage = error instanceof HostedAppDeployError ? error.stage : stage;
      let message = error instanceof Error ? error.message : String(error);

      // Capture Fly runtime logs BEFORE immediately destroying a failed first-deploy VM!
      if (failedStage !== "building" && provisionedAppName && provisionedMachineId) {
        const runtimeOutput = await this.#runtime
          .getLogs({
            runtimeAppName: provisionedAppName,
            runtimeMachineId: provisionedMachineId,
          })
          .catch(() => null);
        if (runtimeOutput?.logs) {
          buildLogs = [buildLogs, runtimeOutput.logs].filter(Boolean).join("\n\n");
          message = `${message}\n\n${runtimeOutput.logs.slice(-failureLogTailBytes)}`;
        }
      }

      if (buildLogs) {
        await this.#store.saveFailedDeployLogs(deploy.id, this.#workerId, buildLogs);
      }
      const clearedFly = await cleanupProvisionedIfFirstDeploy();
      await this.#store
        .markServerDeployFailed({
          deployId: deploy.id,
          workerId: this.#workerId,
          hostedAppId: app.id,
          stage: failedStage,
          message,
          buildLogs,
          liveLost,
          clearedFlyResources: clearedFly,
        })
        .catch(() => undefined);
    } finally {
      clearInterval(heartbeat);
      this.#closing.signal.removeEventListener("abort", onClosing);
      if (replacingMachine || (app.flyVolumeId && !deploy.persistentData)) {
        await this.retireDeployRuntime(deploy.id).catch(console.error);
      }
    }
  }
}
