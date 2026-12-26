import { parseHostConfig } from "@opensteer/config";
import { PersonalDataReset, PersonalOldDatabaseError } from "./personal-data-reset.js";
import { nativePrivateFilesForTest } from "../test-support/native-private-files.js";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeploymentConnection } from "@opensteer/client/connections";
import { testDiscoveryEnvelope } from "@opensteer/client/test-support";
import { createId, type EnvironmentId, type RunnerId } from "@opensteer/core";
import { runnerFinishingSignInMs, runnerFinishingSignInReceipt } from "@opensteer/runner";
import {
  agentHomeUnpreparedMessage,
  personalMovedAwayLine,
  personalUpgradeHeartbeatLine,
  personalUpgradeProgressLine,
  type DesktopPersonalDeploymentStatus,
} from "@opensteer/protocol/desktop";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { PassThrough } from "node:stream";
import { delay } from "@opensteer/shared/delay";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type VerifiedPersonalRuntimeRelease } from "../releases/personal-runtime-release.js";
import { PersonalRuntimeReleaseError } from "../releases/release-artifact.js";
import type { PersonalDeploymentSecrets } from "../secrets/personal-deployment-credentials.js";
import type {
  PersonalDeploymentFilesystemPort,
  PersonalDeploymentManifest,
  PersonalDeploymentManifestRead,
  PersonalDeploymentPreparedPaths,
  PersonalRuntimeIdentity,
} from "../secrets/personal-deployment-store.js";
import {
  NativePersonalDeploymentFilesystem,
  PersonalRuntimeTransitionError,
} from "../secrets/personal-deployment-store.js";
import {
  ProtectedStateUnreadableError,
  ProtectedStorageUnavailableError,
} from "../secrets/protected-json-file.js";
import {
  NativePersonalLoopbackPorts,
  PersonalAdoptionArchiveRefusedError,
  PersonalAdoptionNeedsUpdateError,
  PersonalDeploymentSupervisor,
  PersonalPrivatePortUnavailableError,
  elevatedPostgresMessage,
  postgresPrivilege,
  waitForRunnerBoot,
  type PersonalLoopbackPortPort,
  type PostgresPrivilege,
} from "./personal-deployment-supervisor.js";
import {
  PersonalHostAuthorityMismatchError,
  PersonalHostBootstrapRefusedError,
  PersonalOwnerClaimRequiredError,
  type PersonalHostControlPort,
} from "./personal-host-control.js";
import type {
  PersonalLocalBrowserHandle,
  PersonalLocalRuntimePort,
} from "./personal-local-runtime.js";
import { PersonalDatabaseUpgradeError } from "./personal-postgres-upgrade.js";
import type { PersonalHomeShelf } from "./personal-home-shelf.js";
import {
  PersonalProcessTimeoutError,
  type PersonalChildProcess,
  type PersonalOneShotProcessOptions,
  type PersonalProcessPort,
  type PersonalProcessResult,
  type PersonalProcessSpec,
} from "./personal-process-port.js";

describe("PersonalDeploymentSupervisor", () => {
  it("normalizes receipt deadline expiry during a polling delay to false", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "opensteer-runner-boot-timeout-"));
    const deadline = new AbortController();
    try {
      const waiting = waitForRunnerBoot(path.join(directory, "missing.json"), deadline.signal);
      await new Promise((resolvePromise) => setImmediate(resolvePromise));
      deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
      await expect(waiting).resolves.toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a positive receipt read that finishes after its deadline", async () => {
    const deadline = new AbortController();
    const receipt = deferred<string>();
    const waiting = waitForRunnerBoot(
      "/deferred/runner-receipt.json",
      deadline.signal,
      () => receipt.promise,
    );
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
    deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
    receipt.resolve(
      JSON.stringify({
        port: 43210,
        token: crypto.randomUUID(),
        earlierBootsContained: true,
      }),
    );
    await expect(waiting).resolves.toBe(false);
  });

  it("settles a stalled receipt read as soon as its deadline aborts", async () => {
    const deadline = new AbortController();
    const readStarted = deferred<void>();
    const waiting = waitForRunnerBoot("/stalled/runner-receipt.json", deadline.signal, () => {
      readStarted.resolve();
      return new Promise<string>(() => undefined);
    });
    await readStarted.promise;
    deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
    await expect(waiting).resolves.toBe(false);
  });

  it.each(["/test/Browser Extension", null, "throws"])(
    "passes only a usable extension folder to the Host: %s",
    async (result) => {
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        syncExtensionDirectory: async () => {
          if (result === "throws") throw new Error("sync failed");
          return result;
        },
      });
      try {
        await fixture.supervisor.start();
        expect(specsOf(fixture, "host")[0]!.environment.OPENSTEER_BROWSER_EXTENSION_DIRECTORY).toBe(
          result === "throws" || result === null ? undefined : result,
        );
        expect(fixture.supervisor.status.state).toBe("ready");
      } finally {
        await fixture.supervisor.stop();
      }
    },
  );
  it.each([2, 3])(
    "offers Start fresh for a pre-reset v%s manifest without changing old files",
    async (schemaVersion) => {
      const root = await mkdtemp(path.join(tmpdir(), "supervisor-obsolete-manifest-"));
      const files = new NativePersonalDeploymentFilesystem({
        dataDirectory: root,
        minimumFreeBytes: 0,
      });
      const dataReset = new PersonalDataReset({
        dataDirectory: root,
        privateFiles: await nativePrivateFilesForTest(root),
        cryptography: {
          isAsyncEncryptionAvailable: async () => true,
          getSelectedStorageBackend: () => "keychain",
          encryptStringAsync: async (value) => Buffer.from(value),
          decryptStringAsync: async (value) => ({
            result: value.toString(),
            shouldReEncrypt: false,
          }),
        },
      });
      // The manifest fields from 19aefb63b include the removed absolute workspaceRoot.
      const prior = {
        ...deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
        schemaVersion,
        ...(schemaVersion === 2 ? { authorityEpoch: 37 } : {}),
        workspaceRoot: path.join(root, "old-workspaces"),
      };
      const serialized = `${JSON.stringify(prior)}\n`;
      await writeFile(files.manifestPath, serialized, { mode: 0o600 });
      const plan = await dataReset.plan(prior.deploymentId);
      for (const entry of plan.entries.slice(0, 2)) {
        await mkdir(entry.source, { recursive: true });
        await writeFile(path.join(entry.source, "old-data"), "retained");
      }
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        dataReset,
        files,
      });
      try {
        await expect(fixture.supervisor.resumeIfConfigured()).rejects.toThrow("Start fresh");
        expect(fixture.supervisor.status.state).toBe("repair-required");
        await expect(fixture.supervisor.start()).rejects.toThrow("Start fresh");
        const old = fixture.supervisor.oldData!;
        expect(old.deploymentId).toBe(prior.deploymentId);
        expect(old.entries).toHaveLength(5);
        expect(fixture.processes.specs).toHaveLength(0);
        expect(fixture.credentials.ensure).not.toHaveBeenCalled();
        expect(await readFile(files.manifestPath, "utf8")).toBe(serialized);
        for (const entry of old.entries.slice(0, 2)) {
          expect(await readFile(path.join(entry.source, "old-data"), "utf8")).toBe("retained");
          await expect(readFile(path.join(entry.destination, "old-data"))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
        await fixture.supervisor.startFresh();
        expect(fixture.supervisor.oldData).toBeNull();
        await expect(files.load()).resolves.toBeNull();
        expect(await readFile(old.entries[4]!.destination, "utf8")).toBe(serialized);
        for (const entry of old.entries.slice(0, 2))
          expect(await readFile(path.join(entry.destination, "old-data"), "utf8")).toBe("retained");
      } finally {
        await fixture.supervisor.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("exposes old lineage data and stops before setting aside fixture paths for a desktop relaunch", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "supervisor-reset-"));
    const dataReset = new PersonalDataReset({
      dataDirectory: root,
      privateFiles: await nativePrivateFilesForTest(root),
      cryptography: {
        isAsyncEncryptionAvailable: async () => true,
        getSelectedStorageBackend: () => "keychain",
        encryptStringAsync: async (value) => Buffer.from(value),
        decryptStringAsync: async (value) => ({ result: value.toString(), shouldReEncrypt: false }),
      },
    });
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const fixture = supervisorFixture(configured, undefined, undefined, undefined, { dataReset });
    try {
      fixture.host.waitForHost.mockRejectedValueOnce(new PersonalOldDatabaseError());
      await expect(fixture.supervisor.resumeIfConfigured()).rejects.toThrow(
        "earlier Opensteer lineage",
      );
      expect(fixture.supervisor.status.state).toBe("repair-required");
      const old = fixture.supervisor.oldData!;
      expect(old.deploymentId).toBe(configured.deploymentId);
      expect(old.entries).toHaveLength(5);
      for (const [index, entry] of old.entries.entries()) {
        expect(entry.source.startsWith(root + path.sep)).toBe(true);
        if (index < 2) {
          await mkdir(entry.source, { recursive: true });
          await writeFile(path.join(entry.source, "old-data"), "retained");
        }
      }
      await fixture.supervisor.startFresh();
      expect(fixture.supervisor.oldData).toBeNull();
      expect(fixture.supervisor.status.state).toBe("stopped");
      expect(fixture.release).toHaveBeenCalledOnce();
      expect(await readFile(path.join(old.entries[0]!.destination, "old-data"), "utf8")).toBe(
        "retained",
      );
      expect(await readFile(path.join(old.entries[1]!.destination, "old-data"), "utf8")).toBe(
        "retained",
      );
    } finally {
      await fixture.supervisor.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does nothing on launch until This Computer was chosen", async () => {
    const fixture = supervisorFixture(null);
    expect(fixture.supervisor.status).toMatchObject({
      canStart: false,
      deploymentId: null,
      state: "checking",
      step: "checking-computer",
    });
    await expect(fixture.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      canStart: true,
      state: "stopped",
    });
    expect(fixture.release).not.toHaveBeenCalled();
    expect(fixture.processes.specs).toHaveLength(0);
  });

  it("starts nothing at the launch after this computer's Opensteer was set aside", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "supervisor-after-reset-"));
    const cryptography = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => "keychain" as const,
      encryptStringAsync: async (value: string) => Buffer.from(value),
      decryptStringAsync: async (value: Buffer) => ({
        result: value.toString(),
        shouldReEncrypt: false,
      }),
    };
    try {
      const privateFiles = await nativePrivateFilesForTest(root);
      const earlier = new PersonalDataReset({ dataDirectory: root, privateFiles, cryptography });
      await earlier.execute(await earlier.plan(createId("deployment")));
      // An earlier app kept a finished record forever; that record is no reason to start either.
      await writeFile(
        path.join(root, "personal-reset.v1.json"),
        JSON.stringify({
          version: 1,
          deploymentId: createId("deployment"),
          resetId: crypto.randomUUID(),
          next: 5,
          complete: true,
        }),
        { mode: 0o600 },
      );
      const dataReset = new PersonalDataReset({ dataDirectory: root, privateFiles, cryptography });
      const fixture = supervisorFixture(null, undefined, undefined, undefined, { dataReset });
      await expect(fixture.supervisor.resumeIfConfigured()).resolves.toMatchObject({
        canStart: true,
        deploymentId: null,
        state: "stopped",
      });
      expect(fixture.release).not.toHaveBeenCalled();
      expect(fixture.processes.specs).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not let automatic resume overtake a newer Park during manifest lookup", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const fixture = supervisorFixture(configured);
    const manifest = deferred<PersonalDeploymentManifest | null>();
    const load = vi.spyOn(fixture.files, "load").mockImplementationOnce(() => manifest.promise);

    const resuming = fixture.supervisor.resumeIfConfigured();
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    await fixture.supervisor.park();
    expect(fixture.supervisor.status.state).toBe("stopped");

    manifest.resolve(configured);
    await expect(resuming).resolves.toMatchObject({ state: "stopped" });
    expect(fixture.release).not.toHaveBeenCalled();
    expect(fixture.processes.specs).toHaveLength(0);
    expect(fixture.computerUse.startForSlot).not.toHaveBeenCalled();
  });

  it("does not let a failed manifest lookup overwrite a newer Park", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const fixture = supervisorFixture(configured);
    const manifest = deferred<PersonalDeploymentManifest | null>();
    const load = vi.spyOn(fixture.files, "load").mockImplementationOnce(() => manifest.promise);

    const resuming = fixture.supervisor.resumeIfConfigured();
    const rejected = expect(resuming).rejects.toThrow("manifest unavailable");
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    await fixture.supervisor.park();
    manifest.reject(new Error("manifest unavailable"));

    await rejected;
    expect(fixture.supervisor.status).toMatchObject({ issue: null, state: "stopped" });
    expect(fixture.release).not.toHaveBeenCalled();
    expect(fixture.processes.specs).toHaveLength(0);
  });

  it("does not let delayed old-data planning overwrite a newer Park", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const dataReset = Object.create(PersonalDataReset.prototype) as PersonalDataReset;
    vi.spyOn(dataReset, "pending").mockResolvedValue(null);
    const oldData = deferred<Awaited<ReturnType<PersonalDataReset["plan"]>>>();
    const plan = vi.spyOn(dataReset, "plan").mockImplementation(() => oldData.promise);
    const fixture = supervisorFixture(configured, undefined, undefined, undefined, { dataReset });
    const manifest = deferred<PersonalDeploymentManifest | null>();
    const load = vi.spyOn(fixture.files, "load").mockImplementationOnce(() => manifest.promise);

    const resuming = fixture.supervisor.resumeIfConfigured();
    const rejected = expect(resuming).rejects.toThrow("earlier Opensteer lineage");
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    manifest.reject(new PersonalOldDatabaseError(configured.deploymentId));
    await vi.waitFor(() => expect(plan).toHaveBeenCalledOnce());
    await fixture.supervisor.park();
    oldData.resolve({ kind: "old-data", deploymentId: configured.deploymentId, entries: [] });

    await rejected;
    expect(fixture.supervisor.oldData).toBeNull();
    expect(fixture.supervisor.status).toMatchObject({ issue: null, state: "stopped" });
    expect(fixture.release).not.toHaveBeenCalled();
    expect(fixture.processes.specs).toHaveLength(0);
  });

  it("lets the current explicit start publish a shared manifest rejection", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const fixture = supervisorFixture(configured);
    const manifest = deferred<PersonalDeploymentManifest | null>();
    const load = vi.spyOn(fixture.files, "load").mockImplementationOnce(() => manifest.promise);

    const resuming = fixture.supervisor.resumeIfConfigured();
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    const starting = fixture.supervisor.start();
    const resumeRejected = expect(resuming).rejects.toThrow("manifest unavailable");
    const startRejected = expect(starting).rejects.toThrow("manifest unavailable");
    manifest.reject(new Error("manifest unavailable"));

    await Promise.all([resumeRejected, startRejected]);
    expect(load).toHaveBeenCalledOnce();
    expect(fixture.supervisor.status).toMatchObject({
      issue: { code: "directory-invalid" },
      state: "repair-required",
    });
    expect(fixture.processes.specs).toHaveLength(0);
  });

  it("lets the current explicit start plan old data from a shared manifest rejection", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const dataReset = Object.create(PersonalDataReset.prototype) as PersonalDataReset;
    vi.spyOn(dataReset, "pending").mockResolvedValue(null);
    const planned = {
      kind: "old-data" as const,
      deploymentId: configured.deploymentId,
      entries: [],
    };
    const plan = vi.spyOn(dataReset, "plan").mockResolvedValue(planned);
    const fixture = supervisorFixture(configured, undefined, undefined, undefined, { dataReset });
    const manifest = deferred<PersonalDeploymentManifest | null>();
    const load = vi.spyOn(fixture.files, "load").mockImplementationOnce(() => manifest.promise);

    const resuming = fixture.supervisor.resumeIfConfigured();
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    const starting = fixture.supervisor.start();
    const resumeRejected = expect(resuming).rejects.toThrow("earlier Opensteer lineage");
    const startRejected = expect(starting).rejects.toThrow("earlier Opensteer lineage");
    manifest.reject(new PersonalOldDatabaseError(configured.deploymentId));

    await Promise.all([resumeRejected, startRejected]);
    expect(load).toHaveBeenCalledOnce();
    expect(plan).toHaveBeenCalledOnce();
    expect(fixture.supervisor.oldData).toEqual(planned);
    expect(fixture.supervisor.status).toMatchObject({
      issue: { component: "desktop" },
      state: "repair-required",
    });
    expect(fixture.supervisor.status.issue?.detail).toContain("earlier Opensteer lineage");
    expect(fixture.processes.specs).toHaveLength(0);
  });

  it("honors an explicit start immediately following Park from ready", async () => {
    const fixture = supervisorFixture(null);
    await fixture.supervisor.start();

    const parked = fixture.supervisor.park();
    const restarting = fixture.supervisor.start();

    await parked;
    await expect(restarting).resolves.toMatchObject({ state: "ready" });
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);
    expect(specsOf(fixture, "runner")).toHaveLength(2);

    await fixture.supervisor.stop();
  });

  it("waits past the normal Host deadline while upgrade batches commit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
    );
    const entered = deferred<void>();
    const finish = deferred<void>();
    const verify = fixture.host.waitForHost.getMockImplementation()!;
    fixture.host.waitForHost.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await finish.promise;
      return verify(...args);
    });
    try {
      const starting = fixture.supervisor.resumeIfConfigured();
      await entered.promise;
      const host = childrenOf(fixture, "host")[0]!;
      await vi.advanceTimersByTimeAsync(400);
      host.stdout.write(`${personalUpgradeProgressLine}\n`);
      expect(fixture.supervisor.status.step).toBe("upgrading-database");
      await vi.advanceTimersByTimeAsync(400);
      host.stdout.write(`${personalUpgradeProgressLine}\n`);
      await vi.advanceTimersByTimeAsync(400);
      expect(fixture.processes.kills).toEqual([]);
      finish.resolve();
      await expect(starting).resolves.toMatchObject({ state: "ready" });
    } finally {
      await fixture.supervisor.stop();
      vi.useRealTimers();
    }
  });

  it("keeps a long upgrade statement alive until the overall startup limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
    );
    const entered = deferred<void>();
    fixture.host.waitForHost.mockImplementationOnce(async () => {
      entered.resolve();
      return new Promise(() => undefined);
    });
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      const starting = fixture.supervisor.resumeIfConfigured();
      const rejected = expect(starting).rejects.toThrow("The Personal database upgrade timed out.");
      await entered.promise;
      const host = childrenOf(fixture, "host")[0]!;
      heartbeat = setInterval(() => host.stdout.write(`${personalUpgradeHeartbeatLine}\n`), 400);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(fixture.supervisor.status.step).toBe("upgrading-database");
      expect(fixture.processes.kills).toEqual([]);
      await vi.advanceTimersByTimeAsync(30 * 60_000 - 60_001);
      await rejected;
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      await fixture.supervisor.stop();
      vi.useRealTimers();
    }
  });

  it.each(["crash", "stall"] as const)("relaunches after an upgrade %s", async (failure) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
    );
    const entered = deferred<void>();
    fixture.host.waitForHost.mockImplementationOnce(async () => {
      entered.resolve();
      return new Promise(() => undefined);
    });
    try {
      const starting = fixture.supervisor.resumeIfConfigured();
      const rejected = expect(starting).rejects.toThrow(
        failure === "stall" ? /stopped making progress/u : /Opensteer stopped unexpectedly/u,
      );
      await entered.promise;
      const host = childrenOf(fixture, "host")[0]!;
      host.stdout.write(`${personalUpgradeProgressLine}\n`);
      expect(fixture.supervisor.status.step).toBe("upgrading-database");
      if (failure === "crash") host.emit("exit", 1, null);
      else await vi.advanceTimersByTimeAsync(500);
      await rejected;
      await expect(fixture.supervisor.start()).resolves.toMatchObject({ state: "ready" });
      expect(childrenOf(fixture, "host")).toHaveLength(2);
    } finally {
      await fixture.supervisor.stop();
      vi.useRealTimers();
    }
  });

  it.each([
    ["the converter's own failure", "diagnostic"],
    ["a Host exit with no diagnostic", "crash"],
    ["no progress", "stall"],
    ["the overall ceiling", "ceiling"],
  ] as const)("shows the conversion failure screen after %s", async (_, failure) => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
    );
    fixture.files.pinnedFrom = "1.2.3";
    const entered = deferred<void>();
    fixture.host.waitForHost.mockImplementationOnce(async () => {
      entered.resolve();
      return new Promise(() => undefined);
    });
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      const starting = fixture.supervisor.resumeIfConfigured();
      const rejected = expect(starting).rejects.toThrow(/step "ledger"/u);
      await entered.promise;
      const host = childrenOf(fixture, "host")[0]!;
      host.stdout.write(`${personalUpgradeProgressLine}: ledger\n`);
      expect(fixture.supervisor.status.step).toBe("upgrading-database");
      if (failure === "diagnostic") {
        host.stderr.write(
          'PersonalStateConversionError: Personal state conversion failed at step "ledger": parity\n',
        );
        host.stderr.end();
        host.emit("exit", 1, null);
      } else if (failure === "crash") host.emit("exit", 1, null);
      else if (failure === "stall") await vi.advanceTimersByTimeAsync(500);
      else {
        heartbeat = setInterval(() => host.stdout.write(`${personalUpgradeHeartbeatLine}\n`), 400);
        await vi.advanceTimersByTimeAsync(30 * 60_000);
      }
      await rejected;
      expect(fixture.supervisor.status).toMatchObject({
        canStart: true,
        issue: { code: "personal-conversion-failed", repairAction: "restart-opensteer" },
        state: "repair-required",
      });
      expect(fixture.supervisor.status.issue?.detail).toContain('step "ledger"');
      expect(fixture.supervisor.status.issue?.detail).toContain("Opensteer 1.2.3 can open it");
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      await fixture.supervisor.stop();
      vi.useRealTimers();
    }
  });

  it.each([
    ["only a migration heartbeat, then no progress", "heartbeat"],
    ["a stage, then a crash, with no kept copy", "stage-no-copy"],
  ] as const)("does not claim a kept copy it cannot show: %s", async (_, scenario) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
    );
    fixture.files.pinnedFrom = null;
    const entered = deferred<void>();
    fixture.host.waitForHost.mockImplementationOnce(async () => {
      entered.resolve();
      return new Promise(() => undefined);
    });
    try {
      const starting = fixture.supervisor.resumeIfConfigured();
      const rejected = expect(starting).rejects.toThrow();
      await entered.promise;
      const host = childrenOf(fixture, "host")[0]!;
      if (scenario === "heartbeat") {
        host.stdout.write(`${personalUpgradeHeartbeatLine}\n`);
        await vi.advanceTimersByTimeAsync(500);
      } else {
        host.stdout.write(`${personalUpgradeProgressLine}: ledger\n`);
        host.emit("exit", 1, null);
      }
      await rejected;
      const detail = fixture.supervisor.status.issue?.detail ?? "";
      expect(detail).not.toContain("is kept");
      if (scenario === "heartbeat")
        expect(fixture.supervisor.status.issue?.code).not.toBe("personal-conversion-failed");
      else expect(detail).toContain("No copy from before this update was found");
    } finally {
      await fixture.supervisor.stop();
      vi.useRealTimers();
    }
  });

  describe("on a busy computer", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Lets the clock run until `work` is done: a start also reads real files in between. */
    async function pass<T>(work: Promise<T>): Promise<T> {
      let done = false;
      const settled = () => void (done = true);
      work.then(settled, settled);
      while (!done) {
        await vi.advanceTimersByTimeAsync(100);
        await new Promise((resolve) => setImmediate(resolve));
      }
      return work;
    }

    const returning = () =>
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    /** The app's own limit, as in the released app. */
    const appLimit = { startupTimeoutMs: undefined };

    it("starts though every database check takes longer than two seconds", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const fixture = supervisorFixture(returning(), undefined, undefined, undefined, appLimit);
      let checks = 0;
      vi.spyOn(fixture.processes, "run").mockImplementation(async (_spec, input) => {
        const options = input!;
        const answer = { code: ++checks === 1 ? 1 : 0, signal: null, stderr: "", stdout: "" };
        // The real port ends a command at its limit; the laptop's check took this long.
        await delay(Math.min(2_253, options.timeoutMs), options.signal);
        if (options.timeoutMs < 2_253) throw new PersonalProcessTimeoutError(options.timeoutMs);
        return answer;
      });

      await expect(pass(fixture.supervisor.start())).resolves.toMatchObject({ state: "ready" });
      expect(checks).toBe(2);
      await pass(fixture.supervisor.stop());
    });

    it("starts though the Host takes longer than a minute", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const fixture = supervisorFixture(returning(), undefined, undefined, undefined, appLimit);
      const verify = fixture.host.waitForHost.getMockImplementation()!;
      fixture.host.waitForHost.mockImplementationOnce(async (...args) => {
        await delay(90_000);
        return verify(...args);
      });

      await expect(pass(fixture.supervisor.start())).resolves.toMatchObject({ state: "ready" });
      await pass(fixture.supervisor.stop());
    });

    it("waits for a saved Stop's proof from a Runner that takes longer than ten seconds", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      // The test's clock does not reach the signals Node times by itself.
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const limit = new AbortController();
        setTimeout(() => limit.abort(new DOMException("timed out", "TimeoutError")), ms);
        return limit.signal;
      });
      let written = false;
      const onUncontainedBoot = vi.fn();
      const fixture = supervisorFixture(returning(), undefined, undefined, undefined, {
        ...appLimit,
        agentsStoppedSince: () => "2026-12-12T03:20:00.000Z",
        onUncontainedBoot,
        readRunnerBootReceipt: async () => {
          setTimeout(() => (written = true), 15_000);
          if (!written) throw new Error("not written yet");
          return JSON.stringify({ earlierBootsContained: true, port: 1, token: randomUUID() });
        },
      });

      await expect(pass(fixture.supervisor.start())).resolves.toMatchObject({ state: "ready" });
      expect(onUncontainedBoot).not.toHaveBeenCalled();
    });

    it.each(["host", "postgresql"] as const)(
      "ends the wait for a saved Stop's proof at once when %s stops",
      async (component) => {
        const asked = deferred<void>();
        const onUncontainedBoot = vi.fn();
        const fixture = supervisorFixture(returning(), undefined, undefined, undefined, {
          ...appLimit,
          agentsStoppedSince: () => "2026-12-12T03:20:00.000Z",
          onUncontainedBoot,
          readRunnerBootReceipt: async () => {
            asked.resolve();
            throw new Error("not written yet");
          },
        });
        const starting = expect(fixture.supervisor.start()).rejects.toThrow(
          /stopped unexpectedly/u,
        );
        await asked.promise;
        childrenOf(fixture, component)[0]!.emit("exit", 1, null);
        await starting;
        expect(fixture.supervisor.status).toMatchObject({
          issue: { component },
          state: "repair-required",
        });
        // Nothing is known of the Runner's earlier boots, so nothing is said of them.
        expect(onUncontainedBoot).not.toHaveBeenCalled();
      },
    );

    it("ends every wait at once when a service it needs stops", async () => {
      const bootstrap = supervisorFixture(null, undefined, undefined, undefined, appLimit);
      bootstrap.host.bootstrap.mockImplementationOnce(() => new Promise(() => undefined));
      const claiming = expect(bootstrap.supervisor.start()).rejects.toThrow(
        /stopped unexpectedly/u,
      );
      await vi.waitFor(() => expect(bootstrap.host.bootstrap).toHaveBeenCalledOnce());
      childrenOf(bootstrap, "host")[0]!.emit("exit", 1, null);
      await claiming;

      for (const step of ["ensureAgentHome", "waitForBrowserPlacement"] as const) {
        const fixture = supervisorFixture(null, undefined, undefined, undefined, appLimit);
        fixture.host[step].mockImplementationOnce(() => new Promise(() => undefined));
        const starting = expect(fixture.supervisor.start(), step).rejects.toThrow(
          /stopped unexpectedly/u,
        );
        await vi.waitFor(() => expect(fixture.host[step]).toHaveBeenCalledOnce());
        const observed = observeStatus(fixture.supervisor);
        childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);
        await starting;
        // The window is open by now, so the whole stack comes back by itself.
        await waitForRecovery(fixture, observed);
        await fixture.supervisor.stop();
      }
    });

    it("keeps the kind of a failure the Host names, which says how to repair it", async () => {
      const mismatch = supervisorFixture(returning());
      mismatch.host.waitForHost.mockRejectedValueOnce(new PersonalHostAuthorityMismatchError());
      await expect(mismatch.supervisor.start()).rejects.toThrow(/authority/u);
      expect(mismatch.supervisor.status.issue?.code).toBe("host-authority-mismatch");

      const unclaimed = supervisorFixture(returning());
      unclaimed.host.bootstrap.mockRejectedValueOnce(new PersonalOwnerClaimRequiredError());
      await expect(unclaimed.supervisor.start()).rejects.toThrow(/local owner/u);
      expect(unclaimed.supervisor.status.issue?.code).toBe("personal-bootstrap-unavailable");
    });

    it("stops asking for the database once the start has failed", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const fixture = supervisorFixture(returning());
      const run = vi
        .spyOn(fixture.processes, "run")
        .mockResolvedValue({ code: 2, signal: null, stderr: "", stdout: "" });
      const starting = expect(fixture.supervisor.start()).rejects.toThrow(/stopped unexpectedly/u);
      await vi.waitFor(() => expect(run).toHaveBeenCalled());
      childrenOf(fixture, "postgresql")[0]!.emit("exit", 1, null);
      await pass(starting);
      const asked = run.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(run).toHaveBeenCalledTimes(asked);
    });

    it("can be stopped while Windows is still asked for this account's rights", async () => {
      const asked = vi.fn(() => new Promise<never>(() => undefined));
      const fixture = supervisorFixture(returning(), undefined, undefined, undefined, {
        ...appLimit,
        postgresPrivilege: asked,
      });
      const starting = fixture.supervisor.start();
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
      await fixture.supervisor.stop();
      await expect(starting).resolves.not.toMatchObject({ state: "ready" });
      expect(fixture.supervisor.status.state).toBe("stopped");
    });
  });

  it("resumes a returning Personal deployment through Host readiness", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const fixture = supervisorFixture(configured);
    const states: string[] = [];
    fixture.supervisor.subscribe((status) => states.push(status.state));

    expect(fixture.supervisor.status.state).toBe("checking");
    const resume = fixture.supervisor.resumeIfConfigured();
    expect(fixture.catalog.upsertAndSelect).not.toHaveBeenCalled();
    await expect(resume).resolves.toMatchObject({
      deploymentId: configured.deploymentId,
      state: "ready",
    });
    expect(states[0]).toBe("checking");
    expect(states).toContain("starting");
    expect(states.at(-1)).toBe("ready");
    expect(fixture.catalog.upsertAndSelect).toHaveBeenCalledOnce();
    await fixture.supervisor.stop();
  });

  it("publishes the owned Host before Runner connection and cancels the pending tail on stop", async () => {
    // First setup: the Host has no main computer until the Runner enrolls, so setup stays.
    const fresh = supervisorFixture(null);
    fresh.host.waitForRunner.mockReturnValueOnce(new Promise(() => undefined));
    const setup = fresh.supervisor.start();
    await vi.waitFor(() => expect(fresh.host.waitForRunner).toHaveBeenCalledOnce());
    expect(fresh.supervisor.status.state).toBe("starting");
    await fresh.supervisor.stop();
    await setup;

    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
    );
    fixture.host.waitForRunner.mockReturnValueOnce(new Promise(() => undefined));
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => expect(fixture.host.waitForRunner).toHaveBeenCalledOnce());
    expect(fixture.supervisor.status.state).toBe("ready");
    expect(fixture.catalog.upsertAndSelect).toHaveBeenCalledOnce();
    expect(fixture.supervisor.ownsHostSession({ access: "owner" })).toBe(true);
    expect(fixture.supervisor.start()).toBe(starting);
    await fixture.supervisor.stop();
    await starting;
    expect(fixture.supervisor.status.state).toBe("stopped");
    expect(fixture.browsers[0]?.stop).toHaveBeenCalledOnce();
    expect(fixture.computerUse.stopForSlot).toHaveBeenCalledOnce();
    expect(fixture.host.ensureAgentHome).not.toHaveBeenCalled();
  });

  it("starts browser, shell environment and computer use before PostgreSQL readiness", async () => {
    const resolve = vi.fn(async () => ({ PATH: "/usr/bin" }));
    const fixture = supervisorFixture(null, { resolve });
    const postgres = deferred<Awaited<ReturnType<MemoryProcesses["run"]>>>();
    vi.spyOn(fixture.processes, "run").mockReturnValueOnce(postgres.promise);
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => expect(fixture.processes.run).toHaveBeenCalledOnce());
    expect(fixture.localRuntimes.startBrowser).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledOnce();
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();
    expect(fixture.host.waitForHost).not.toHaveBeenCalled();
    fixture.supervisor.quiesce();
    postgres.resolve({ code: 0, signal: null, stderr: "", stdout: "" });
    await starting;
    await fixture.supervisor.stop();
  });

  it("cleans up independent startup handles that finish after Host launch fails", async () => {
    const fixture = supervisorFixture(null);
    const browser = deferred<TestLocalBrowserHandle>();
    const computer = deferred<{ token: string; url: URL }>();
    fixture.localRuntimes.startBrowser.mockReturnValueOnce(browser.promise);
    fixture.computerUse.startForSlot.mockReturnValueOnce(computer.promise);
    fixture.host.waitForHost.mockRejectedValueOnce(new Error("Host launch failed"));
    const starting = fixture.supervisor.start();
    const rejected = expect(starting).rejects.toThrow("Host launch failed");
    await vi.waitFor(() => expect(fixture.host.waitForHost).toHaveBeenCalledOnce());
    const handle = new TestLocalBrowserHandle(fixture.lifecycle, "desktop-browser");
    browser.resolve(handle);
    computer.resolve({ token: "test", url: new URL("http://127.0.0.1:7788") });
    await rejected;
    expect(handle.stop).toHaveBeenCalledOnce();
    expect(fixture.computerUse.stopForSlot).toHaveBeenCalledOnce();
    expect(fixture.processes.kills).toEqual(["host:SIGTERM", "postgresql:SIGTERM"]);
    await fixture.supervisor.stop();
  });

  it("does not publish a failed start after Park and Start overtake its cleanup", async () => {
    const withinGrace = deferred<boolean>();
    const settled = deferred<boolean>();
    let drains = 0;
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
      undefined,
      undefined,
      undefined,
      {
        computerUse: {
          workerDisconnected: () =>
            drains++ === 0
              ? { settled: settled.promise, withinGrace: withinGrace.promise }
              : { settled: Promise.resolve(true), withinGrace: Promise.resolve(true) },
        },
      },
    );
    const observed = observeStatus(fixture.supervisor);
    fixture.host.waitForHost.mockRejectedValueOnce(new Error("host start failed"));
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());

    const parked = fixture.supervisor.park();
    const replacement = fixture.supervisor.start();
    withinGrace.resolve(true);
    settled.resolve(true);

    await expect(starting).resolves.toBeDefined();
    await expect(parked).resolves.toBeUndefined();
    await expect(replacement).resolves.toMatchObject({ state: "ready" });
    expect(observed.some(({ issue }) => issue?.detail.includes("host start failed") === true)).toBe(
      false,
    );
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);

    await fixture.supervisor.stop();
  });

  it("does not publish old-data failure after Park and Start overtake planning", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const dataReset = Object.create(PersonalDataReset.prototype) as PersonalDataReset;
    vi.spyOn(dataReset, "pending").mockResolvedValue(null);
    const oldData = deferred<Awaited<ReturnType<PersonalDataReset["plan"]>>>();
    const plan = vi.spyOn(dataReset, "plan").mockImplementation(() => oldData.promise);
    const fixture = supervisorFixture(configured, undefined, undefined, undefined, { dataReset });
    fixture.host.waitForHost.mockRejectedValueOnce(
      new PersonalOldDatabaseError(configured.deploymentId),
    );
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => expect(plan).toHaveBeenCalledOnce());

    const parked = fixture.supervisor.park();
    const replacement = fixture.supervisor.start();
    oldData.resolve({ kind: "old-data", deploymentId: configured.deploymentId, entries: [] });

    await expect(starting).resolves.toBeDefined();
    await expect(parked).resolves.toBeUndefined();
    await expect(replacement).resolves.toMatchObject({ state: "ready" });
    expect(fixture.supervisor.oldData).toBeNull();
    expect(fixture.supervisor.status.issue).toBeNull();
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);

    await fixture.supervisor.stop();
  });

  it("recovers a Runner crash during the ready startup tail through degraded backoff", async () => {
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
    );
    const observed = observeStatus(fixture.supervisor);
    fixture.host.waitForRunner.mockReturnValueOnce(new Promise(() => undefined));
    const starting = fixture.supervisor.start();
    const rejected = expect(starting).rejects.toThrow(/Local agents/u);
    await vi.waitFor(() => expect(fixture.host.waitForRunner).toHaveBeenCalledOnce());
    expect(fixture.supervisor.status.state).toBe("ready");
    childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);
    await rejected;
    await waitForRecovery(fixture, observed);
    expect(childrenOf(fixture, "runner")).toHaveLength(2);
    await fixture.supervisor.stop();
  });

  it("does not recover a ready-tail start superseded by synchronous Park and Start", async () => {
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
      undefined,
      undefined,
      undefined,
      { restartBackoffMs: 60_000 },
    );
    const observed = observeStatus(fixture.supervisor);
    fixture.host.waitForRunner.mockReturnValueOnce(new Promise(() => undefined));
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => expect(fixture.host.waitForRunner).toHaveBeenCalledOnce());
    expect(fixture.supervisor.status.state).toBe("ready");

    const parked = fixture.supervisor.park();
    const replacement = fixture.supervisor.start();

    await expect(starting).resolves.toBeDefined();
    await expect(parked).resolves.toBeUndefined();
    await expect(replacement).resolves.toMatchObject({ state: "ready" });
    expect(observed.some(({ state }) => state === "degraded")).toBe(false);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);
    expect(specsOf(fixture, "runner")).toHaveLength(2);

    await fixture.supervisor.stop();
  });

  it("does not publish ready when a required child exits during converted-state marking", async () => {
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
      undefined,
      undefined,
      undefined,
      { restartBackoffMs: 60_000 },
    );
    const marking = deferred<void>();
    fixture.files.markPersonalStateConverted.mockImplementationOnce(() => marking.promise);
    const starting = fixture.supervisor.start();
    const rejected = expect(starting).rejects.toThrow(/Local agents/u);
    await vi.waitFor(() => expect(fixture.files.markPersonalStateConverted).toHaveBeenCalledOnce());

    childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);
    marking.resolve();

    await rejected;
    expect(fixture.supervisor.status).toMatchObject({
      issue: { code: "runner-unavailable" },
      state: "degraded",
    });
    await fixture.supervisor.stop();
  });

  it("offers this Mac's own name, creates the Deployment with the one chosen, and keeps it", async () => {
    const fixture = supervisorFixture(null);
    await expect(fixture.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "stopped",
    });
    // The name a setup offer shows is the Mac's own, not its DNS-safe hostname.
    expect(fixture.supervisor.status.name).toBe("Studio Mac");
    const named: (string | undefined)[] = [];
    fixture.supervisor.subscribe((status) => {
      if (status.deploymentId) named.push(status.name);
    });

    await expect(fixture.supervisor.start({ name: "  Workshop  " })).resolves.toMatchObject({
      name: "Workshop",
      state: "ready",
    });
    expect(named.every((name) => name === "Workshop")).toBe(true);
    expect(fixture.files.manifest?.name).toBe("Workshop");
    const host = fixture.processes.specs.find(({ component }) => component === "host")!;
    expect(host.environment.OPENSTEER_DEPLOYMENT_NAME).toBe("Workshop");

    await fixture.supervisor.stop();

    // A start opens the Deployment that exists; a name only names a new one.
    const existing = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, name: "Workshop", ownerInitialized: true }),
    );
    await expect(existing.supervisor.start({ name: "Other" })).resolves.toMatchObject({
      name: "Workshop",
      state: "ready",
    });
    await existing.supervisor.stop();
  });

  it("starts the Host, its Runner and messaging trusting this computer's certificates and none the app's environment names", async () => {
    const fixture = supervisorFixture(null, {
      resolve: async () => ({ HOME: "/Users/test", PATH: "/usr/bin", ...untrustedTrustInputs }),
    });
    await fixture.supervisor.start();

    for (const component of ["host", "runner", "messaging"] as const) {
      const spec = fixture.processes.specs.findLast(
        (candidate) => candidate.component === component,
      )!;
      expect(spec.environment.NODE_USE_SYSTEM_CA, component).toBe("1");
      for (const name of Object.keys(untrustedTrustInputs).filter(
        (name) => name !== "NODE_USE_SYSTEM_CA",
      )) {
        expect(spec.environment, component).not.toHaveProperty(name);
        expect(spec.secretEnvironment ?? {}, component).not.toHaveProperty(name);
      }
    }
    // PostgreSQL is not Node; it is started as before.
    for (const spec of fixture.processes.specs.filter(
      ({ component }) => component === "postgresql",
    ))
      expect(spec.environment).not.toHaveProperty("NODE_USE_SYSTEM_CA");
    await fixture.supervisor.stop();
  });

  it("starts native dependencies in order, keeps one owner Environment, and selects only when ready", async () => {
    const fixture = supervisorFixture(null);
    await expect(fixture.supervisor.start()).resolves.toMatchObject({
      deploymentId: expect.any(String),
      environmentId: expect.any(String),
      state: "ready",
      step: "ready",
    });
    expect(fixture.processes.specs.map(({ component }) => component)).toEqual([
      "postgresql",
      "postgresql",
      "postgresql",
      "host",
      "runner",
      "messaging",
    ]);
    const host = fixture.processes.specs[3]!;
    const runner = fixture.processes.specs[4]!;
    const config = parseHostConfig({ ...host.environment, ...host.secretInput });
    expect(config.mode).toBe("production");
    expect(config.personal).toMatchObject({
      environmentId: runner.environment.OPENSTEER_ENVIRONMENT_ID,
    });
    expect(host.environment).toMatchObject({
      OPENSTEER_DEPLOYMENT_NAME: "Studio Mac",
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
    });
    expect(host.environment).not.toHaveProperty("OPENSTEER_HOST_NATIVE_FS_HELPER");
    expect(host.environment).not.toHaveProperty("OPENSTEER_NATIVE_FS_HELPER");
    expect(host.environment).not.toHaveProperty("OPENSTEER_RUNNER_DATA_DIR");
    expect(host.environment).not.toHaveProperty("OPENSTEER_LOCAL_WORKSPACE_ROOT");
    expect(host.environment).not.toHaveProperty("OPENSTEER_LOCAL_WORKSPACE_REGISTRY_PATH");
    expect(host.secretInput?.OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(runner.environment.OPENSTEER_ENVIRONMENT_ID).toBe(
      host.environment.OPENSTEER_HOSTING_ENVIRONMENT_ID,
    );
    expect(runner.environment).toMatchObject({
      OPENSTEER_BROWSER_HARNESS: fixture.releaseValue.entrypoints.browserHarness,
      OPENSTEER_CODEX_EXECUTABLE: fixture.releaseValue.harnesses.codex,
      OPENSTEER_NATIVE_FS_HELPER: fixture.releaseValue.entrypoints.nativeFsHelper,
      OPENSTEER_NODE_EXECUTABLE: fixture.releaseValue.entrypoints.node,
      OPENSTEER_RUNNER_NAME: "Studio Mac",
    });
    expect(fixture.processes.specs.some(({ executable }) => /docker/iu.test(executable))).toBe(
      false,
    );
    expect(JSON.stringify(fixture.files.manifest)).not.toContain(
      host.secretInput?.OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN,
    );
    expect(fixture.host.bootstrap).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      host.secretInput?.OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN,
      expect.any(AbortSignal),
    );
    expect(fixture.lifecycle).toEqual(
      expect.arrayContaining([
        "host.bootstrap",
        "browser.start",
        "runner.spawn",
        "host.waitForRunner",
        "host.ensureAgentHome",
      ]),
    );
    expect(fixture.lifecycle.indexOf("host.bootstrap")).toBeLessThan(
      fixture.lifecycle.indexOf("runner.spawn"),
    );
    expect(fixture.lifecycle.indexOf("host.waitForRunner")).toBeLessThan(
      fixture.lifecycle.indexOf("host.ensureAgentHome"),
    );
    expect(fixture.catalog.upsertAndSelect).toHaveBeenCalledOnce();
    expect(fixture.supervisor.status.components).toMatchObject({
      browser: { state: "ready", version: null },
      runner: { state: "ready", version: fixture.releaseValue.identity.runnerVersion },
    });
    // The Electron browser has no identity of its own: the Runner reaches it
    // over a loopback bridge, and only the Runner holds an enrollment.
    expect(fixture.localRuntimes.startBrowser).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: "desktop-browser",
        paths: expect.objectContaining({
          browserProfileRoot: fixture.files.paths.browserProfileRoot,
        }),
      }),
    );
    expect(runner.environment.OPENSTEER_BROWSER_BRIDGE_URL).toBe("http://127.0.0.1:4399/");
    expect(runner.environment.OPENSTEER_BROWSER_RUNTIME_ID).toBe("desktop-browser");
    expect(runner.environment.OPENSTEER_BROWSER_SIGN_IN).toBe("1");
    expect(runner.environment.OPENSTEER_BROWSER_PERSON_FILL).toBe("1");
    expect(runner.secretInput?.OPENSTEER_BROWSER_BRIDGE_TOKEN).toBe("bridge-token");
    expect(runner.environment).not.toHaveProperty("OPENSTEER_BROWSER_BRIDGE_TOKEN");
    // Computer use reaches the Main Runner too: it is this Mac's own Runner.
    // Its token, like every Runner credential, travels on stdin, never in the
    // environment any process of this user could read.
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledWith(
      fixture.files.manifest?.deploymentId,
      {
        deploymentId: fixture.files.manifest?.deploymentId,
        hostInstanceId: fixture.files.manifest?.hostInstanceId,
        runnerId: fixture.files.manifest?.runnerId,
      },
    );
    expect(runner.environment.OPENSTEER_COMPUTER_USE_BRIDGE_URL).toBe(
      "ws://127.0.0.1:7788/v1/computer-use",
    );
    // So it carries this Mac's iMessage chat as well, as a second Mac's Runner does.
    expect(runner.environment.OPENSTEER_RUNNER_MODULES).toBe(
      "agents,browser,integrations,messaging,shell",
    );
    expect(runner.secretInput?.OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN).toBe("c".repeat(43));
    expect(runner.environment).not.toHaveProperty("OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN");
    expect(runner.secretEnvironment).toBeUndefined();
    expect(Object.keys(runner.environment).filter((name) => /TOKEN/u.test(name))).toEqual([]);

    await fixture.supervisor.stop();
    expect(fixture.computerUse.stopForSlot).toHaveBeenCalledOnce();
    expect(fixture.processes.kills).toEqual([
      "messaging:SIGTERM",
      "runner:SIGTERM",
      "host:SIGTERM",
      "postgresql:SIGTERM",
    ]);
    expect(fixture.lifecycle.slice(-5)).toEqual([
      "messaging.stop",
      "browser.stop",
      "runner.stop",
      "host.stop",
      "postgresql.stop",
    ]);
  });

  it("waits for the returning Runner before inspecting an existing Main Workspace", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const fixture = supervisorFixture(configured);

    await fixture.supervisor.resumeIfConfigured();

    expect(fixture.lifecycle.indexOf("host.waitForRunner")).toBeLessThan(
      fixture.lifecycle.indexOf("host.ensureAgentHome"),
    );
    expect(fixture.host.ensureAgentHome).toHaveBeenCalledWith(
      expect.any(String),
      configured.deploymentId,
      expect.any(AbortSignal),
    );
    await fixture.supervisor.stop();
  });

  it("keeps browser placement progressing after publishing Host readiness", async () => {
    const fixture = supervisorFixture(null);
    const placement = deferred<void>();
    fixture.host.waitForBrowserPlacement.mockReturnValueOnce(placement.promise);
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => {
      expect(fixture.supervisor.status).toMatchObject({
        components: { browser: { state: "starting" } },
        state: "ready",
      });
    });
    expect(fixture.catalog.upsertAndSelect).toHaveBeenCalledOnce();
    placement.resolve();
    await expect(starting).resolves.toMatchObject({
      components: { browser: { state: "ready", version: null } },
      state: "ready",
    });
    await fixture.supervisor.stop();
  });

  /**
   * Identity is the resolver's half of ownership, so what is asserted here is
   * the liveness half: a ready stack owns the session an owner attachment
   * names, and a stopped one owns nothing.
   */
  it("retains the owner claim only while its exact Host is running", async () => {
    const fixture = supervisorFixture(null);
    await fixture.supervisor.start();
    const connection = fixture.catalog.upsertAndSelect.mock.calls[0]![0];

    expect(fixture.supervisor.ownsHostSession({ access: "owner" })).toBe(true);
    await expect(fixture.supervisor.recoverOwnerSession({ access: "owner" })).resolves.toBe(true);
    const runtime = (await fixture.supervisor.current())!;
    const authorization = fixture.supervisor.executorAuthorization(runtime);
    expect(authorization).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/u);
    expect(fixture.host.claimOwner).toHaveBeenCalledWith(
      connection.authority.document.canonicalOrigin,
      expect.objectContaining({ deploymentId: connection.authority.document.deploymentId }),
      authorization.slice(7),
      expect.any(AbortSignal),
    );

    expect(() =>
      fixture.supervisor.executorAuthorization({
        ...runtime,
        discovery: { ...runtime.discovery, hostInstanceId: createId("hostInstance") },
      }),
    ).toThrow("supervisor-owned Personal Host");

    // A remote attachment to the very same Deployment is not an owner session.
    expect(fixture.supervisor.ownsHostSession({ access: "connect" })).toBe(false);
    await expect(fixture.supervisor.recoverOwnerSession({ access: "connect" })).resolves.toBe(
      false,
    );

    await fixture.supervisor.stop();
    expect(fixture.supervisor.ownsHostSession({ access: "owner" })).toBe(false);
    await expect(fixture.supervisor.recoverOwnerSession({ access: "owner" })).resolves.toBe(false);
    expect(fixture.host.claimOwner).toHaveBeenCalledOnce();
    expect(() => fixture.supervisor.executorAuthorization(runtime)).toThrow(
      "supervisor-owned Personal Host",
    );
  });

  it("classifies Browser placement timeout as a Browser repair", async () => {
    const fixture = supervisorFixture(null);
    fixture.host.waitForBrowserPlacement.mockImplementationOnce(() => new Promise(() => undefined));
    await expect(fixture.supervisor.start()).rejects.toThrow(/browser didn't start in time/u);
    expect(fixture.supervisor.status).toMatchObject({
      issue: { code: "browser-unavailable", component: "browser" },
      state: "degraded",
    });
    await fixture.supervisor.stop();
    expect(fixture.browsers[0]?.stop).toHaveBeenCalledOnce();
    expect(fixture.processes.kills).toEqual([
      "runner:SIGTERM",
      "host:SIGTERM",
      "postgresql:SIGTERM",
    ]);
  });

  it("cancels the placement poll and binds it to this deployment's Environment", async () => {
    const fixture = supervisorFixture(null);
    let pollSignal: AbortSignal | undefined;
    fixture.host.waitForBrowserPlacement.mockImplementationOnce((...arguments_: unknown[]) => {
      pollSignal = arguments_[4] as AbortSignal;
      return new Promise(() => undefined);
    });
    await expect(fixture.supervisor.start()).rejects.toThrow(/browser didn't start in time/u);
    expect(pollSignal?.aborted).toBe(true);
    const call = fixture.host.waitForBrowserPlacement.mock.calls[0] as unknown[];
    expect(call[1]).toBe(fixture.supervisor.status.deploymentId);
    expect(call[2]).toBe(fixture.supervisor.status.environmentId);
    expect(call[3]).toBe("desktop-browser");
    await fixture.supervisor.stop();
  });

  it("tears down every child when this computer's browser cannot start", async () => {
    const fixture = supervisorFixture(null);
    fixture.localRuntimes.startBrowser.mockRejectedValueOnce(new Error("browser bridge failed"));
    await expect(fixture.supervisor.start()).rejects.toThrow("browser bridge failed");
    expect(fixture.supervisor.status).toMatchObject({
      issue: { code: "browser-unavailable", component: "browser" },
      state: "repair-required",
    });
    // The browser comes up before the Runner that relays it, so a failed
    // bridge leaves only the Host and its database to tear down.
    expect(fixture.processes.kills).toEqual(["host:SIGTERM", "postgresql:SIGTERM"]);
  });

  it("refuses to run PostgreSQL with administrative rights before initdb, and says what to change", async () => {
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      postgresPrivilege: async () => "elevated",
    });
    await expect(fixture.supervisor.start()).rejects.toThrow(/can't start its database/u);
    expect(fixture.supervisor.status).toMatchObject({
      issue: { code: "database-initialization-failed", component: "postgresql" },
      state: "repair-required",
    });
    expect(fixture.processes.specs.filter(({ component }) => component === "postgresql")).toEqual(
      [],
    );
    expect(fixture.files.stageDatabaseInitPassword).not.toHaveBeenCalled();
  });

  it("preserves macOS PostgreSQL socket behavior and disables Unix sockets on Windows/Linux", async () => {
    const fixture = supervisorFixture(null);
    await expect(fixture.supervisor.start()).resolves.toMatchObject({ state: "ready" });
    const postgres = fixture.processes.specs.find(({ executable }) =>
      executable.endsWith("/postgres"),
    );
    expect(postgres?.arguments).toContain("listen_addresses=127.0.0.1");
    if (process.platform === "darwin") {
      expect(postgres?.arguments).not.toContain("unix_socket_directories=");
    } else {
      expect(postgres?.arguments).toContain("unix_socket_directories=");
    }
    await fixture.supervisor.stop();
  });

  it("initializes PostgreSQL from a staged password file that is removed afterwards", async () => {
    const fixture = supervisorFixture(null);
    await expect(fixture.supervisor.start()).resolves.toMatchObject({ state: "ready" });
    const initdb = fixture.processes.specs.find(({ executable }) => executable.endsWith("initdb"));
    expect(initdb?.arguments).toContain("--pwfile=/data/tmp/initdb-password");
    expect(initdb?.arguments).not.toContain("--pwfile=-");
    expect(initdb?.stdin).toBeUndefined();
    expect(fixture.files.stageDatabaseInitPassword).toHaveBeenCalledOnce();
    expect(fixture.files.discardDatabaseInitPassword).toHaveBeenCalledOnce();
    expect(fixture.files.stagedDatabasePassword).toBeNull();
    await fixture.supervisor.stop();
  });

  it("resumes a durable deployment without replacing its stable IDs", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const fixture = supervisorFixture(configured);
    await expect(fixture.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "ready",
    });
    expect(fixture.files.create).not.toHaveBeenCalled();
    const runner = fixture.processes.specs.findLast(({ component }) => component === "runner")!;
    expect(runner.environment.OPENSTEER_ENVIRONMENT_ID).toBe(configured.environmentId);
    expect(runner.environment.OPENSTEER_RUNNER_ID).toBe(configured.runnerId);
    await fixture.supervisor.stop();
  });

  it("atomically adopts a verified same-platform, same-PostgreSQL-major runtime update", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const nextRelease = verifiedRelease({ hostVersion: "1.2.4", runnerVersion: "2.3.5" });
    const fixture = supervisorFixture(configured, undefined, nextRelease);

    await expect(fixture.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "ready",
    });
    expect(fixture.files.manifest).toMatchObject({
      deploymentId: configured.deploymentId,
      environmentId: configured.environmentId,
      release: nextRelease.identity,
      revision: configured.revision + 1,
    });
    expect(fixture.processes.specs.find(({ component }) => component === "host")?.executable).toBe(
      nextRelease.entrypoints.host,
    );
    await fixture.supervisor.stop();
  });

  it("after the conversion, snapshots the stopped database before an app update commits and never blocks it", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const nextRelease = verifiedRelease({ hostVersion: "1.2.4", runnerVersion: "2.3.5" });
    const fixture = supervisorFixture(configured, undefined, nextRelease);
    const atSnapshot: unknown[] = [];
    fixture.files.snapshotDatabase.mockImplementation(async () => {
      atSnapshot.push({
        revision: fixture.files.manifest?.revision,
        processes: fixture.processes.specs.length,
      });
      return "20261028T120000Z-1.2.3";
    });

    await expect(fixture.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "ready",
    });
    expect(fixture.files.snapshotDatabase).toHaveBeenCalledWith(
      configured,
      nextRelease.identity,
      expect.any(Date),
      false,
    );
    // Before the cutover and before PostgreSQL or the Host ran.
    expect(atSnapshot).toEqual([{ revision: configured.revision, processes: 0 }]);
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        event: "personal-database-snapshot",
        snapshot: "20261028T120000Z-1.2.3",
      }),
    );
    await fixture.supervisor.stop();

    const unchanged = supervisorFixture(fixture.files.manifest, undefined, nextRelease);
    await expect(unchanged.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "ready",
    });
    expect(unchanged.files.snapshotDatabase).not.toHaveBeenCalled();
    await unchanged.supervisor.stop();

    const fresh = supervisorFixture(
      deploymentManifest({ databaseInitialized: false }),
      undefined,
      nextRelease,
    );
    await expect(fresh.supervisor.resumeIfConfigured()).resolves.toMatchObject({ state: "ready" });
    expect(fresh.files.snapshotDatabase).not.toHaveBeenCalled();
    await fresh.supervisor.stop();

    const failing = supervisorFixture(configured, undefined, nextRelease);
    failing.files.snapshotDatabase.mockRejectedValue(new Error("ENOTSUP: clone unsupported"));
    await expect(failing.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "ready",
    });
    expect(failing.files.manifest?.release).toEqual(nextRelease.identity);
    expect(failing.logs).toContainEqual(
      expect.objectContaining({
        event: "personal-database-snapshot-skipped",
        error: "ENOTSUP: clone unsupported",
      }),
    );
    await failing.supervisor.stop();
  });

  it("retries before the release cutover and resumes only the committed release after it", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const nextRelease = verifiedRelease({ hostVersion: "1.2.4", runnerVersion: "2.3.5" });
    const beforeCommit = supervisorFixture(configured, undefined, nextRelease);
    beforeCommit.files.failNextSave = true;
    await expect(beforeCommit.supervisor.resumeIfConfigured()).rejects.toThrow(
      "simulated manifest interruption",
    );
    expect(beforeCommit.files.manifest?.release).toEqual(configured.release);
    expect(beforeCommit.processes.specs).toHaveLength(0);

    const retry = supervisorFixture(beforeCommit.files.manifest, undefined, nextRelease);
    await expect(retry.supervisor.resumeIfConfigured()).resolves.toMatchObject({ state: "ready" });
    expect(retry.files.manifest?.release).toEqual(nextRelease.identity);
    await retry.supervisor.stop();

    const afterCommit = supervisorFixture(retry.files.manifest, undefined, nextRelease);
    await expect(afterCommit.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "ready",
    });
    expect(afterCommit.files.manifest?.revision).toBe(retry.files.manifest?.revision);
    await afterCommit.supervisor.stop();
  });

  it("starts Try again from the saved manifest after a failed start already advanced it", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const nextRelease = verifiedRelease({ hostVersion: "1.2.4", runnerVersion: "2.3.5" });
    const fixture = supervisorFixture(configured, undefined, nextRelease);
    fixture.host.waitForHost.mockRejectedValueOnce(new Error("host refused readiness"));

    await expect(fixture.supervisor.resumeIfConfigured()).rejects.toThrow("host refused readiness");
    // The failed attempt had already committed the update.
    expect(fixture.files.manifest).toMatchObject({
      release: nextRelease.identity,
      revision: configured.revision + 1,
    });

    // Failure mode: Try again reuses the manifest read at launch, so every
    // attempt reports a concurrent change until the app is relaunched.
    await expect(fixture.supervisor.start()).resolves.toMatchObject({ state: "ready" });
    await expect(fixture.supervisor.start()).resolves.toMatchObject({ state: "ready" });
    expect(fixture.files.manifest?.revision).toBe(configured.revision + 1);
    await fixture.supervisor.stop();
  });

  it("reads the manifest again after a failed lookup instead of failing every later start", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const fixture = supervisorFixture(configured);
    vi.spyOn(fixture.files, "load").mockRejectedValueOnce(
      new Error("EACCES: permission denied, open '/data/deployment.json'"),
    );

    await expect(fixture.supervisor.resumeIfConfigured()).rejects.toThrow(/permission denied/u);
    expect(fixture.supervisor.status).toMatchObject({
      canStart: true,
      issue: { code: "directory-invalid" },
      state: "repair-required",
    });
    // Failure mode: the rejected lookup is cached, so Try again can never succeed.
    await expect(fixture.supervisor.start()).resolves.toMatchObject({
      deploymentId: configured.deploymentId,
      state: "ready",
    });
    await fixture.supervisor.stop();
  });

  it("names a plain disk error on a start for what it is, and Try again starts", async () => {
    // Failure mode: too many open files reading the release reads as a
    // tampered release, and a full disk writing the secrets as an unavailable
    // keychain, each sending the person to repair the wrong thing.
    const files = supervisorFixture(null);
    files.release.mockRejectedValueOnce(diskError("EMFILE"));
    await expect(files.supervisor.start()).rejects.toThrow(/EMFILE/u);
    expect(files.supervisor.status).toMatchObject({
      canStart: true,
      issue: { code: "unexpected", component: "desktop", repairAction: "open-diagnostics" },
      state: "repair-required",
    });
    await expect(files.supervisor.start()).resolves.toMatchObject({ state: "ready" });
    await files.supervisor.stop();

    const full = supervisorFixture(null);
    full.credentials.ensure.mockRejectedValueOnce(diskError("ENOSPC"));
    await expect(full.supervisor.start()).rejects.toThrow(/ENOSPC/u);
    expect(full.supervisor.status).toMatchObject({
      canStart: true,
      issue: {
        code: "disk-space-insufficient",
        component: "desktop",
        repairAction: "free-disk-space",
      },
      state: "repair-required",
    });
    await expect(full.supervisor.start()).resolves.toMatchObject({ state: "ready" });
    await full.supervisor.stop();
  });

  it("blocks unsupported PostgreSQL-major changes until an explicit data migration exists", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const incompatible = verifiedRelease({ postgresMajor: 19, postgresVersion: "19.0.0" });
    const fixture = supervisorFixture(configured, undefined, incompatible);

    await expect(fixture.supervisor.resumeIfConfigured()).rejects.toThrow(/major migration/u);
    expect(fixture.supervisor.status).toMatchObject({ state: "update-required" });
    expect(fixture.processes.specs).toHaveLength(0);
    expect(fixture.files.manifest?.release).toEqual(configured.release);
  });

  it("blocks PostgreSQL 17 -> 18 when the runtime lacks a legacy PostgreSQL 17 binary", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const withoutLegacy = verifiedRelease({
      legacyPostgres: null,
      postgresMajor: 18,
      postgresVersion: "18.7.0",
    });
    const fixture = supervisorFixture(configured, undefined, withoutLegacy);

    await expect(fixture.supervisor.resumeIfConfigured()).rejects.toThrow(
      /does not include a PostgreSQL 17 binary/u,
    );
    expect(fixture.supervisor.status).toMatchObject({ state: "update-required" });
    expect(fixture.processes.specs).toHaveLength(0);
    expect(fixture.files.manifest?.release).toEqual(configured.release);
  });

  it("automatically upgrades a PostgreSQL 17 deployment to 18 and commits the release before starting Host", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const pg18 = verifiedRelease({
      legacyPostgres: {
        major: 17,
        postgres: "/release/postgres-legacy-17/bin/postgres",
        version: "17.11.0",
      },
      postgresMajor: 18,
      postgresVersion: "18.7.0",
    });
    const upgradePostgres = vi.fn(async () => ({
      databases: ["postgres"],
      snapshotName: "20261207T120000Z-1.2.3",
    }));
    const fixture = supervisorFixture(configured, undefined, pg18, undefined, { upgradePostgres });

    await expect(fixture.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "ready",
    });
    expect(upgradePostgres).toHaveBeenCalledOnce();
    expect(fixture.files.snapshotDatabase).not.toHaveBeenCalled();
    expect(fixture.files.manifest?.release).toEqual(pg18.identity);
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        event: "personal-postgres-major-upgrade",
        fromMajor: 17,
        snapshot: "20261207T120000Z-1.2.3",
        toMajor: 18,
      }),
    );
    await fixture.supervisor.stop();
  });

  it("leaves the manifest on PostgreSQL 17 without starting Host if the 17 -> 18 upgrade fails, and retries cleanly", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const pg18 = verifiedRelease({
      legacyPostgres: {
        major: 17,
        postgres: "/release/postgres-legacy-17/bin/postgres",
        version: "17.11.0",
      },
      postgresMajor: 18,
      postgresVersion: "18.7.0",
    });
    const upgradePostgres = vi
      .fn()
      .mockRejectedValueOnce(new PersonalDatabaseUpgradeError("pg_restore failed"))
      .mockResolvedValueOnce({
        databases: ["postgres"],
        snapshotName: "20261207T120000Z-1.2.3",
      });
    const fixture = supervisorFixture(configured, undefined, pg18, undefined, { upgradePostgres });

    await expect(fixture.supervisor.resumeIfConfigured()).rejects.toThrow(/pg_restore failed/u);
    expect(fixture.supervisor.status).toMatchObject({
      canStart: true,
      issue: { code: "database-initialization-failed", component: "postgresql" },
      state: "repair-required",
    });
    expect(fixture.files.manifest?.release).toEqual(configured.release);
    expect(specsOf(fixture, "host")).toHaveLength(0);

    await expect(fixture.supervisor.start()).resolves.toMatchObject({ state: "ready" });
    expect(fixture.files.manifest?.release).toEqual(pg18.identity);
    await fixture.supervisor.stop();
  });

  it("refuses to roll a committed Personal runtime backward", async () => {
    const current = deploymentManifest({
      databaseInitialized: true,
      ownerInitialized: true,
      release: verifiedRelease({ hostVersion: "1.3.0", runnerVersion: "2.4.0" }).identity,
    });
    const oldBundle = verifiedRelease();
    const fixture = supervisorFixture(current, undefined, oldBundle);

    await expect(fixture.supervisor.resumeIfConfigured()).rejects.toThrow(/move backward/u);
    expect(fixture.supervisor.status).toMatchObject({ state: "update-required" });
    expect(fixture.files.manifest?.release).toEqual(current.release);
    expect(fixture.processes.specs).toHaveLength(0);
  });

  it("stops the partial stack and reports a bounded repair state when Host readiness fails", async () => {
    const fixture = supervisorFixture(null);
    fixture.host.waitForHost.mockRejectedValueOnce(new Error("host refused readiness"));
    await expect(fixture.supervisor.start()).rejects.toThrow("host refused readiness");
    expect(fixture.supervisor.status).toMatchObject({
      canStart: true,
      issue: { code: "host-unavailable", component: "host" },
      state: "repair-required",
    });
    expect(fixture.processes.kills).toEqual(["host:SIGTERM", "postgresql:SIGTERM"]);
    expect(JSON.stringify(fixture.supervisor.status)).not.toContain("claim");
  });

  it("tells the person which part stopped, and the log what it said, without secrets", async () => {
    const fixture = supervisorFixture(null);
    fixture.host.waitForHost.mockImplementationOnce(() => new Promise(() => undefined));
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => {
      expect(
        fixture.processes.children.find(({ component }) => component === "host"),
      ).toBeDefined();
    });
    const host = fixture.processes.children.find(({ component }) => component === "host");
    if (!host) throw new Error("Host test process was not created");
    host.stderr.write("token=private-value invalid Host configuration\n");
    host.stderr.end();
    host.emit("exit", 1, null);

    await expect(starting).rejects.toThrow("Opensteer stopped unexpectedly.");
    expect(fixture.supervisor.status.issue?.detail).toBe("Opensteer stopped unexpectedly.");
    expect(fixture.logs).toContainEqual({
      component: "host",
      error: "exit 1",
      event: "desktop.personal.service-stopped",
      output: "credential=[redacted] invalid Host configuration",
    });
  });

  it("tells creating the database that ran out of time in words, and the log the command", async () => {
    const fixture = supervisorFixture(null);
    vi.spyOn(fixture.processes, "run").mockRejectedValueOnce(
      new PersonalProcessTimeoutError(300_000),
    );

    await expect(fixture.supervisor.start()).rejects.toThrow(
      "Your private database didn't start in time.",
    );
    expect(fixture.supervisor.status.issue?.detail).not.toContain("deadline");
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        error: expect.stringContaining("exceeded its 300000ms deadline"),
        event: "desktop.startup.step.failed",
        step: "database",
      }),
    );
  });

  it("scrubs a configured proxy password from what a service said", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://alice:p@ss/word@proxy.invalid:8080");
    try {
      const fixture = supervisorFixture(null);
      fixture.host.waitForHost.mockImplementationOnce(() => new Promise(() => undefined));
      const starting = fixture.supervisor.start();
      await vi.waitFor(() => {
        expect(
          fixture.processes.children.find(({ component }) => component === "host"),
        ).toBeDefined();
      });
      const host = fixture.processes.children.find(({ component }) => component === "host");
      if (!host) throw new Error("Host test process was not created");
      host.stderr.write("network authentication failed for password p@ss/word\n");
      host.stderr.end();
      host.emit("exit", 1, null);

      await expect(starting).rejects.toThrow("Opensteer stopped unexpectedly.");
      expect(fixture.logs).toContainEqual(
        expect.objectContaining({
          output: "network authentication failed for password [REDACTED]",
        }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a pinned copy before converting, and refuses the update when it cannot", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const nextRelease = verifiedRelease({ hostVersion: "1.2.4", runnerVersion: "2.3.5" });

    const refused = supervisorFixture(configured, undefined, nextRelease);
    refused.files.converted = false;
    refused.files.snapshotDatabase.mockRejectedValue(new Error("ENOSPC: no space left"));
    await expect(refused.supervisor.resumeIfConfigured()).rejects.toThrow(/couldn't keep a copy/u);
    expect(refused.supervisor.status).toMatchObject({
      canStart: true,
      issue: { code: "disk-space-insufficient", repairAction: "free-disk-space" },
      state: "repair-required",
    });
    // No copy, no conversion: the old release is still the committed one and nothing ran.
    expect(refused.files.manifest?.release).toEqual(configured.release);
    expect(refused.processes.specs).toEqual([]);

    const pinned = supervisorFixture(configured, undefined, nextRelease);
    pinned.files.converted = false;
    await expect(pinned.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "ready",
    });
    expect(pinned.files.snapshotDatabase).toHaveBeenCalledWith(
      configured,
      nextRelease.identity,
      expect.any(Date),
      true,
    );
    // The first healthy start releases the pin.
    expect(pinned.files.markPersonalStateConverted).toHaveBeenCalledTimes(1);
    expect(pinned.files.converted).toBe(true);
    await pinned.supervisor.stop();

    // A failed conversion, then another build before any healthy start: the
    // cluster may be partly converted, so it is not pinned over the pristine copy.
    const later = supervisorFixture(
      configured,
      undefined,
      verifiedRelease({ hostVersion: "1.2.5", runnerVersion: "2.3.6" }),
    );
    later.files.converted = false;
    later.files.pinnedFrom = "1.2.3";
    await expect(later.supervisor.resumeIfConfigured()).resolves.toMatchObject({
      state: "ready",
    });
    expect(later.files.snapshotDatabase).not.toHaveBeenCalled();
    expect(later.files.pinnedFrom).toBe("1.2.3");
    await later.supervisor.stop();
  });

  it("names the failed conversion step and the version that opens the kept copy", async () => {
    const fixture = supervisorFixture(null);
    fixture.files.pinnedFrom = "1.2.3";
    fixture.host.waitForHost.mockImplementationOnce(() => new Promise(() => undefined));
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => {
      expect(
        fixture.processes.children.find(({ component }) => component === "host"),
      ).toBeDefined();
    });
    const host = fixture.processes.children.find(({ component }) => component === "host")!;
    host.stderr.write(
      'PersonalStateConversionError: Personal state conversion failed at step "verify": Personal conversion parity check failed\n',
    );
    host.stderr.end();
    host.emit("exit", 1, null);

    await expect(starting).rejects.toThrow(/step "verify"/u);
    expect(fixture.supervisor.status).toMatchObject({
      canStart: true,
      issue: {
        code: "personal-conversion-failed",
        component: "host",
        repairAction: "restart-opensteer",
      },
      state: "repair-required",
    });
    expect(fixture.supervisor.status.issue?.detail).toContain("Opensteer 1.2.3 can open it");
    expect(fixture.files.markPersonalStateConverted).not.toHaveBeenCalled();
  });

  it("asks for an update, and never offers to start fresh, when a newer Opensteer updated the data", async () => {
    const plan = vi.fn();
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      dataReset: { plan, pending: async () => null } as unknown as PersonalDataReset,
    });
    fixture.host.waitForHost.mockImplementationOnce(() => new Promise(() => undefined));
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => {
      expect(
        fixture.processes.children.find(({ component }) => component === "host"),
      ).toBeDefined();
    });
    const host = fixture.processes.children.find(({ component }) => component === "host")!;
    host.stderr.write(
      "NewerDatabaseError: A newer Opensteer updated this database (9999_future). Use that release or a later one to open it.\n",
    );
    host.stderr.end();
    host.emit("exit", 1, null);

    await expect(starting).rejects.toThrow("update Opensteer to open it");
    expect(fixture.supervisor.status).toMatchObject({
      canStart: false,
      issue: { code: "update-incompatible", repairAction: "update-opensteer" },
      state: "update-required",
    });
    expect(plan).not.toHaveBeenCalled();
    expect(fixture.supervisor.oldData).toBeNull();
  });

  it("keeps what the services wrote out of the words for a wait that reached its limit", async () => {
    const fixture = supervisorFixture(null);
    fixture.host.waitForRunner.mockImplementationOnce(() => new Promise(() => undefined));
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => {
      expect(
        fixture.processes.children.find(({ component }) => component === "runner"),
      ).toBeDefined();
    });
    const runner = fixture.processes.children.find(({ component }) => component === "runner");
    if (!runner) throw new Error("Runner test process was not created");
    runner.stderr.write(`${"preceding runner output ".repeat(120)}\n`);
    runner.stderr.write("token=private-value runner could not enroll\n");

    await expect(starting).rejects.toThrow("Local agents didn't start in time.");
    expect(fixture.supervisor.status.issue?.detail).toBe(
      "Local agents didn't start in time. This computer may be very busy.",
    );
    const failed = fixture.logs.find(({ event }) => event === "desktop.personal.wait-failed");
    expect(failed?.component).toBe("runner");
    expect(failed?.output).toContain("credential=[redacted] runner could not enroll");
    expect(JSON.stringify(fixture.logs)).not.toContain("private-value");
    await fixture.supervisor.stop();
  });

  it("ends the wait for a Runner that never reports Agent home, and names what is missing", async () => {
    const fixture = supervisorFixture(null);
    fixture.host.waitForRunner.mockImplementationOnce(
      (_origin, _deploymentId, _environmentId, _runnerId, _signal, onPending) => {
        onPending?.("agent-home");
        return new Promise(() => undefined);
      },
    );

    await expect(fixture.supervisor.start()).rejects.toThrow(
      "This computer didn't finish preparing your agent's home folder.",
    );
    expect(fixture.supervisor.status).toMatchObject({
      issue: { code: "runner-unavailable", component: "runner" },
      state: "repair-required",
    });
    expect(fixture.host.ensureAgentHome).not.toHaveBeenCalled();
    await fixture.supervisor.stop();
  });

  it("ends the wait at once when the Runner says it cannot prepare Agent home and will not try again", async () => {
    const report = (retrying: boolean) =>
      `${JSON.stringify({ code: "EACCES", level: "error", message: agentHomeUnpreparedMessage, retrying })}\n`;
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      startupTimeoutMs: undefined,
    });
    const waiting = deferred<(pending: "agent-home" | undefined) => void>();
    fixture.host.waitForRunner.mockImplementationOnce(
      (_origin, _deploymentId, _environmentId, _runnerId, _signal, onPending) => {
        waiting.resolve(onPending!);
        return new Promise(() => undefined);
      },
    );
    let ended = false;
    const starting = fixture.supervisor.start().finally(() => {
      ended = true;
    });
    starting.catch(() => undefined);
    const pending = await waiting.promise;
    const runner = childrenOf(fixture, "runner")[0]!;

    // A Runner that goes on trying, and a Host that does not wait for it, end nothing.
    pending("agent-home");
    runner.stdout.write(report(true));
    pending(undefined);
    runner.stdout.write(report(false));
    await new Promise((resolve) => setImmediate(resolve));
    expect(ended).toBe(false);

    pending("agent-home");
    await expect(starting).rejects.toThrow(
      "This computer couldn't prepare your agent's home folder.",
    );
    expect(fixture.supervisor.status).toMatchObject({
      issue: { code: "runner-unavailable", component: "runner" },
      state: "repair-required",
    });
    await fixture.supervisor.stop();
  });

  it("names the service that failed, not the release, when its output mentions release words", async () => {
    const fixture = supervisorFixture(null);
    fixture.host.waitForRunner.mockImplementationOnce(() => new Promise(() => undefined));
    const starting = fixture.supervisor.start();
    await vi.waitFor(() => expect(childrenOf(fixture, "runner")).toHaveLength(1));
    childrenOf(fixture, "runner")[0]!.stderr.write(
      "ENOENT: image digest is incompatible with a corrupt cache\n",
    );

    await expect(starting).rejects.toThrow(/didn't start in time/u);
    // Failure mode: the words are read as a tampered or incompatible release,
    // which hides the Runner and, as update-required, removes Try again.
    expect(fixture.supervisor.status).toMatchObject({
      canStart: true,
      issue: { code: "runner-unavailable", component: "runner" },
      state: "repair-required",
    });
  });

  it("fails safely when a persisted private port is occupied without changing authority", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const fixture = supervisorFixture(configured, undefined, undefined, {
      assertAvailable: vi.fn(async (_port, component) => {
        if (component === "host") {
          throw new PersonalPrivatePortUnavailableError("host");
        }
      }),
    });

    await expect(fixture.supervisor.resumeIfConfigured()).rejects.toThrow(/already in use/u);
    expect(fixture.supervisor.status).toMatchObject({
      issue: { code: "private-port-unavailable", component: "host" },
      state: "repair-required",
    });
    expect(fixture.processes.specs).toHaveLength(0);
    expect(fixture.files.manifest).toEqual(configured);
  });

  it("keeps first-run ports stable if availability is lost before service launch", async () => {
    const loopbackPorts = {
      assertAvailable: vi.fn(async () => {
        throw new PersonalPrivatePortUnavailableError("postgresql");
      }),
    };
    const fixture = supervisorFixture(null, undefined, undefined, loopbackPorts);
    await expect(fixture.supervisor.start()).rejects.toThrow(/already in use/u);
    const committed = fixture.files.manifest;
    expect(committed).not.toBeNull();
    expect(fixture.files.create).toHaveBeenCalledOnce();
    expect(fixture.processes.specs).toHaveLength(0);
    await expect(fixture.supervisor.start()).rejects.toThrow(/already in use/u);
    expect(fixture.files.manifest).toEqual(committed);
    expect(fixture.files.create).toHaveBeenCalledOnce();
  });

  it("detects a real loopback listener before launching a saved component", async () => {
    const listener = createServer();
    await new Promise<void>((resolvePromise, rejectPromise) => {
      listener.once("error", rejectPromise);
      listener.listen({ host: "127.0.0.1", port: 0 }, resolvePromise);
    });
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("test listener has no TCP port");
    try {
      await expect(
        new NativePersonalLoopbackPorts().assertAvailable(address.port, "host"),
      ).rejects.toMatchObject({
        component: "host",
        name: "PersonalPrivatePortUnavailableError",
      });
    } finally {
      await new Promise<void>((resolvePromise, rejectPromise) =>
        listener.close((error) => (error ? rejectPromise(error) : resolvePromise())),
      );
    }
  });

  it("gives this computer's messaging service the Host it attaches to and the enrollment the Host was configured with", async () => {
    const fixture = supervisorFixture(null);
    await fixture.supervisor.start();
    const host = fixture.processes.specs.findLast(({ component }) => component === "host")!;
    const messaging = fixture.processes.specs.findLast(
      ({ component }) => component === "messaging",
    )!;

    expect(messaging.executable).toBe(fixture.releaseValue.entrypoints.channelRuntime);
    expect(messaging.environment).toMatchObject({
      OPENSTEER_MESSAGING_BIND_ADDRESS: "127.0.0.1",
      OPENSTEER_MESSAGING_DATA_DIR: "/data/channel-runtime",
      OPENSTEER_MESSAGING_HOST_URL: host.environment.OPENSTEER_CANONICAL_ORIGIN,
      OPENSTEER_MESSAGING_NAME: "This computer's messaging",
      OPENSTEER_MODE: host.environment.OPENSTEER_MODE,
    });
    expect(Number(messaging.environment.OPENSTEER_MESSAGING_PORT)).toBeGreaterThan(0);
    // One token, two halves: the Host pre-registers the enrollment and the
    // messaging service redeems it, exactly as the compose stack does.
    expect(messaging.secretInput?.OPENSTEER_RUNNER_ENROLLMENT_TOKEN).toBe("m".repeat(64));
    expect(host.secretInput?.OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN).toBe(
      "m".repeat(64),
    );
    expect(messaging.environment).not.toHaveProperty("OPENSTEER_RUNNER_ENROLLMENT_TOKEN");
    expect(messaging.secretEnvironment).toBeUndefined();
    // Messaging attaches to a Host that is already serving.
    expect(fixture.lifecycle.indexOf("host.bootstrap")).toBeLessThan(
      fixture.lifecycle.indexOf("messaging.spawn"),
    );
    expect(fixture.supervisor.status.components.messaging).toEqual({
      state: "ready",
      version: null,
    });
    await fixture.supervisor.stop();
  });

  it("stays ready with a messaging issue when the messaging service cannot start", async () => {
    const fixture = supervisorFixture(null);
    fixture.processes.refuseToSpawn.add("messaging");

    await expect(fixture.supervisor.start()).resolves.toMatchObject({
      components: { messaging: { state: "failed" } },
      issue: { code: "messaging-unavailable", component: "messaging" },
      state: "ready",
    });
    // Everything messaging rides on is still running and still selected.
    expect(fixture.supervisor.status.components).toMatchObject({
      browser: { state: "ready" },
      host: { state: "ready" },
      runner: { state: "ready" },
    });
    expect(fixture.catalog.upsertAndSelect).toHaveBeenCalledOnce();
    expect(fixture.processes.kills).toEqual([]);
    await fixture.supervisor.stop();
  });

  it("restarts only the messaging service when it exits, backing off and keeping the stack ready", async () => {
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      restartBackoffMs: 25,
    });
    await fixture.supervisor.start();
    const observed: DesktopPersonalDeploymentStatus[] = [];
    fixture.supervisor.subscribe((status) => observed.push(status));

    const messagingChildren = () =>
      fixture.processes.children.filter(({ component }) => component === "messaging");
    const scheduledDelays: number[] = [];
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      for (const generation of [1, 2]) {
        const messaging = messagingChildren().at(-1);
        if (!messaging) throw new Error("Messaging test process was not created");
        messaging.stderr.write("token=private-value messaging could not enroll\n");
        messaging.stderr.end();
        const beforeCalls = setTimeoutSpy.mock.calls.length;
        messaging.emit("exit", 1, null);
        await vi.waitFor(() => expect(messagingChildren()).toHaveLength(generation + 1), {
          interval: 5,
        });
        const backoffCall = setTimeoutSpy.mock.calls
          .slice(beforeCalls)
          .find(([, delayMs]) => typeof delayMs === "number" && delayMs >= 25);
        scheduledDelays.push(Number(backoffCall?.[1]));
      }
    } finally {
      setTimeoutSpy.mockRestore();
    }

    // Exponential, not immediate: 25ms then 50ms. Checking the delay passed to
    // setTimeout avoids 1ms wall-clock (`Date.now()`) vs monotonic-timer skew.
    expect(scheduledDelays).toEqual([25, 50]);
    await vi.waitFor(() => {
      expect(fixture.supervisor.status).toMatchObject({
        components: { messaging: { state: "ready" } },
        issue: null,
        state: "ready",
      });
    });
    // Each restart re-proves the new process attached before calling it ready.
    expect(fixture.host.waitForMessaging).toHaveBeenCalledTimes(3);
    const restarting = observed.find(
      (status) =>
        status.components.messaging.state === "degraded" &&
        status.issue?.code === "messaging-unavailable",
    );
    expect(restarting?.state).toBe("ready");
    expect(restarting?.issue?.detail).toBe(
      "Messaging stopped unexpectedly. Trying again in 1 second.",
    );
    expect(fixture.logs).toContainEqual({
      component: "messaging",
      error: "exit 1",
      event: "desktop.personal.service-stopped",
      output: "credential=[redacted] messaging could not enroll",
    });
    // A messaging crash never restarts the graph it rides on.
    expect(fixture.processes.kills).toEqual([]);
    await fixture.supervisor.stop();
  });

  it("keeps restarting messaging past the old budget without restarting siblings", async () => {
    const fixture = supervisorFixture(null);
    await fixture.supervisor.start();
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      childrenOf(fixture, "messaging").at(-1)!.emit("exit", 1, null);
      await vi.waitFor(() => expect(childrenOf(fixture, "messaging")).toHaveLength(iteration + 1), {
        interval: 5,
      });
      await vi.waitFor(
        () => expect(fixture.supervisor.status.components.messaging.state).toBe("ready"),
        { interval: 5 },
      );
    }
    expect(fixture.processes.kills).toEqual([]);
    await fixture.supervisor.stop();
  });

  it("holds messaging at starting until its readiness route reports the Host attached", async () => {
    const fixture = supervisorFixture(null);
    const attached = deferred<void>();
    fixture.host.waitForMessaging.mockReturnValueOnce(attached.promise);

    const starting = fixture.supervisor.start();
    await vi.waitFor(() => {
      expect(fixture.processes.specs.some(({ component }) => component === "messaging")).toBe(true);
    });
    expect(fixture.supervisor.status.components.messaging.state).toBe("starting");

    attached.resolve();
    await expect(starting).resolves.toMatchObject({
      components: { messaging: { state: "ready" } },
      issue: null,
      state: "ready",
    });
    const messaging = fixture.processes.specs.findLast(
      ({ component }) => component === "messaging",
    )!;
    // Readiness is proved on the messaging process's own loopback port.
    expect(fixture.host.waitForMessaging).toHaveBeenCalledWith(
      `http://127.0.0.1:${messaging.environment.OPENSTEER_MESSAGING_PORT}`,
      fixture.supervisor.status.deploymentId,
      expect.any(AbortSignal),
    );
    await fixture.supervisor.stop();
  });

  it("reports a messaging issue when readiness never arrives, without killing the process", async () => {
    const fixture = supervisorFixture(null);
    fixture.host.waitForMessaging.mockImplementationOnce(() => new Promise(() => undefined));

    await expect(fixture.supervisor.start()).resolves.toMatchObject({
      components: { messaging: { state: "degraded" } },
      issue: { code: "messaging-unavailable", component: "messaging" },
      state: "ready",
    });
    expect(fixture.supervisor.status.issue?.detail).toContain("Messaging didn't start in time.");
    expect(fixture.supervisor.status.components).toMatchObject({
      browser: { state: "ready" },
      host: { state: "ready" },
      runner: { state: "ready" },
    });
    // The service may still attach, so it is left running and still supervised:
    // the shutdown that follows is the first thing to stop it.
    expect(fixture.processes.kills).toEqual([]);
    await fixture.supervisor.stop();
    expect(fixture.processes.kills).toContain("messaging:SIGTERM");
  });

  it("leaves channel-runtime stopped at boot when no external messaging connections exist and starts it on demand", async () => {
    const fixture = supervisorFixture(null);
    fixture.host.hasExternalMessagingConnections.mockResolvedValue(false);

    await expect(fixture.supervisor.start()).resolves.toMatchObject({
      components: {
        browser: { state: "ready" },
        host: { state: "ready" },
        messaging: { state: "stopped" },
        runner: { state: "ready" },
      },
      issue: null,
      state: "ready",
    });
    expect(specsOf(fixture, "messaging")).toEqual([]);
    expect(fixture.host.waitForMessaging).not.toHaveBeenCalled();

    const host = specsOf(fixture, "host")[0]!;
    const demandUrl = host.environment.OPENSTEER_MESSAGING_DEMAND_URL;
    const demandToken = host.secretInput?.OPENSTEER_MESSAGING_DEMAND_TOKEN;
    expect(demandUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/ensure-messaging$/);
    expect(demandToken).toBeTruthy();

    const unauthorized = await fetch(demandUrl!, { method: "POST" });
    expect(unauthorized.status).toBe(401);
    expect(specsOf(fixture, "messaging")).toEqual([]);

    const authorized = await fetch(demandUrl!, {
      headers: { authorization: `Bearer ${demandToken}` },
      method: "POST",
    });
    expect(authorized.status).toBe(200);
    expect(specsOf(fixture, "messaging")).toHaveLength(1);
    expect(fixture.host.waitForMessaging).toHaveBeenCalledOnce();
    expect(fixture.supervisor.status.components.messaging.state).toBe("ready");

    await fixture.supervisor.stop();
    expect(fixture.processes.kills).toContain("messaging:SIGTERM");
  });

  describe("crash recovery", () => {
    /**
     * The Runner keeps executing while its Host connection is down and
     * re-attaches its Runs to the next Host at the same origin, so a Host crash
     * must cost only the Host process. Each failure mode below names a way the
     * targeted restart could lose Runs, strand the Runner, or outlive the
     * crash-loop guard.
     */
    it("spawns the hosting Runner in the saved mode and requires a shutdown receipt", async () => {
      const stoppedSince = "2026-11-20T09:00:00.000Z";
      const runnerDirectory = await mkdtemp(path.join(tmpdir(), "opensteer-saved-stop-runner-"));
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        agentsStoppedSince: () => stoppedSince,
      });
      Object.assign(fixture.files.paths, { runnerDataDirectory: runnerDirectory });
      const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
      vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
        const child = originalSpawn(spec);
        const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT;
        if (spec.component === "runner" && receipt) {
          mkdirSync(path.dirname(receipt), { recursive: true });
          writeFileSync(
            receipt,
            JSON.stringify({
              port: 43210,
              token: crypto.randomUUID(),
              earlierBootsContained: true,
            }),
            "utf8",
          );
        }
        return child;
      });
      try {
        await fixture.supervisor.start();
        expect(
          specsOf(fixture, "runner")[0]!.environment.OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE,
        ).toBe(stoppedSince);
        await expect(fixture.supervisor.stop()).rejects.toThrow("Opensteer did not stop cleanly");
      } finally {
        await rm(runnerDirectory, { recursive: true, force: true });
      }
    });

    it.each([
      ["waits longer for a Runner that says it is renewing a sign-in", true],
      ["ends in time a Runner that only takes long to stop", false],
    ])("%s", async (_case, renewing) => {
      const dir = await mkdtemp(path.join(tmpdir(), "opensteer-runner-renewing-"));
      const onFinishingSignIn = vi.fn();
      const fixture = supervisorFixture(
        deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
        undefined,
        undefined,
        undefined,
        { agentsStoppedSince: () => null, onFinishingSignIn },
      );
      Object.assign(fixture.files.paths, { runnerDataDirectory: dir });
      const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
      vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
        const child = originalSpawn(spec);
        const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT;
        if (spec.component !== "runner" || !receipt) return child;
        const ready = { port: 43210, token: crypto.randomUUID(), earlierBootsContained: true };
        const proof = {
          bootId: "rbt_renewing",
          processIdentities: [],
          termination: "proven",
          unconfirmedScopes: [],
        };
        mkdirSync(path.dirname(receipt), { recursive: true });
        writeFileSync(receipt, JSON.stringify(ready), "utf8");
        const terminate = child.terminate.bind(child);
        let finishes: NodeJS.Timeout | undefined;
        vi.spyOn(child, "terminate").mockImplementation(async (mode) => {
          clearTimeout(finishes);
          if (mode === "force") return terminate(mode);
          if (renewing) writeFileSync(receipt, runnerFinishingSignInReceipt, "utf8");
          // Longer than the 500 ms that anything here has to stop.
          finishes = setTimeout(() => {
            writeFileSync(receipt, JSON.stringify(proof), "utf8");
            void terminate(mode);
          }, 900);
        });
        return child;
      });
      try {
        await fixture.supervisor.start();
        const stopped = fixture.supervisor.stop();
        if (renewing) {
          await stopped;
          expect(onFinishingSignIn).toHaveBeenCalledExactlyOnceWith(runnerFinishingSignInMs);
          expect(fixture.processes.kills).not.toContain("runner:SIGKILL");
        } else {
          await expect(stopped).rejects.toThrow("Opensteer did not stop cleanly");
          expect(onFinishingSignIn).not.toHaveBeenCalled();
          expect(fixture.processes.kills).toContain("runner:SIGKILL");
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("stops cleanly when quit arrives before a newly spawned Runner writes its startup receipt", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "opensteer-runner-early-stop-"));
      const fixture = supervisorFixture(
        deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
        undefined,
        undefined,
        undefined,
        {
          agentsStoppedSince: () => null,
        },
      );
      Object.assign(fixture.files.paths, { runnerDataDirectory: dir });
      fixture.host.waitForRunner.mockReturnValueOnce(new Promise(() => undefined));
      try {
        const starting = fixture.supervisor.start();
        await vi.waitFor(() => expect(fixture.host.waitForRunner).toHaveBeenCalledOnce());
        expect(
          specsOf(fixture, "runner")[0]!.environment.OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE,
        ).toBe("running");
        await expect(fixture.supervisor.stop()).resolves.toBeUndefined();
        await starting;
        expect(fixture.supervisor.status.state).toBe("stopped");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("still requires a shutdown proof if a Runner wrote its startup receipt before stopping", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "opensteer-runner-started-no-proof-"));
      const fixture = supervisorFixture(
        deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
        undefined,
        undefined,
        undefined,
        {
          agentsStoppedSince: () => null,
        },
      );
      Object.assign(fixture.files.paths, { runnerDataDirectory: dir });
      const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
      const receiptWritten = Promise.withResolvers<void>();
      vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
        const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT;
        if (spec.component === "runner" && receipt) {
          void mkdir(path.dirname(receipt), { recursive: true })
            .then(() =>
              writeFile(
                receipt,
                JSON.stringify({
                  port: 43210,
                  token: crypto.randomUUID(),
                  earlierBootsContained: true,
                }),
                "utf8",
              ),
            )
            .then(() => receiptWritten.resolve());
        }
        return originalSpawn(spec);
      });
      fixture.host.waitForRunner.mockReturnValueOnce(new Promise(() => undefined));
      try {
        const starting = fixture.supervisor.start();
        await vi.waitFor(() => expect(fixture.host.waitForRunner).toHaveBeenCalledOnce());
        await receiptWritten.promise;
        await expect(fixture.supervisor.stop()).rejects.toThrow("Opensteer did not stop cleanly");
        await starting;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("retires crash recovery when Park and a newer Start overtake its backoff", async () => {
      const withinGrace = deferred<boolean>();
      const settled = deferred<boolean>();
      let drains = 0;
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        computerUse: {
          workerDisconnected: () =>
            drains++ === 0
              ? { settled: settled.promise, withinGrace: withinGrace.promise }
              : { settled: Promise.resolve(true), withinGrace: Promise.resolve(true) },
        },
        restartBackoffMs: 60_000,
      });
      await fixture.supervisor.start();

      childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);
      await vi.waitFor(() =>
        expect(fixture.supervisor.status).toMatchObject({
          issue: { code: "runner-unavailable" },
          state: "degraded",
        }),
      );

      const parked = fixture.supervisor.park();
      const parkRejected = expect(parked).rejects.toThrow("Opensteer did not stop cleanly");
      const replacement = fixture.supervisor.start();
      await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
      withinGrace.resolve(false);

      // Park is bounded by its grace result, not the unbounded secure-cleanup
      // settlement retained for the replacement Start.
      await parkRejected;
      expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();
      expect(specsOf(fixture, "runner")).toHaveLength(1);

      settled.resolve(true);
      await expect(replacement).resolves.toMatchObject({ state: "ready" });
      expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);
      expect(specsOf(fixture, "runner")).toHaveLength(2);

      await fixture.supervisor.stop();
    });

    it("does not let Retry accept early ready from an incomplete full recovery", async () => {
      const fixture = supervisorFixture(
        deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
      );
      await fixture.supervisor.start();
      fixture.host.waitForRunner.mockReturnValueOnce(new Promise(() => undefined));

      childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);
      await vi.waitFor(() => {
        expect(fixture.host.waitForRunner).toHaveBeenCalledTimes(2);
        expect(fixture.supervisor.status.state).toBe("ready");
      });

      const retry = fixture.supervisor.start();
      await expect(retry).resolves.toMatchObject({ state: "ready" });
      expect(fixture.host.waitForRunner).toHaveBeenCalledTimes(3);
      expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(3);
      expect(specsOf(fixture, "runner")).toHaveLength(3);
      expect(fixture.supervisor.status.components.runner.state).toBe("ready");

      await fixture.supervisor.stop();
    });

    it.each([true, false])(
      "observes an ordinary Runner receipt without replacing a healthy stack: %s",
      async (contained) => {
        const onContainedBoot = vi.fn();
        const onUncontainedBoot = vi.fn();
        const runnerDirectory = await mkdtemp(
          path.join(tmpdir(), "opensteer-ordinary-host-crash-"),
        );
        const fixture = supervisorFixture(
          deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
          undefined,
          undefined,
          undefined,
          {
            agentsStoppedSince: () => null,
            onContainedBoot,
            onUncontainedBoot,
          },
        );
        Object.assign(fixture.files.paths, { runnerDataDirectory: runnerDirectory });
        const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
        vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
          const child = originalSpawn(spec);
          const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT;
          if (spec.component !== "runner" || !receipt) return child;
          mkdirSync(path.dirname(receipt), { recursive: true });
          writeFileSync(
            receipt,
            JSON.stringify({
              port: 43210,
              token: crypto.randomUUID(),
              earlierBootsContained: contained,
            }),
            "utf8",
          );
          const terminate = child.terminate.bind(child);
          vi.spyOn(child, "terminate").mockImplementation(async (mode) => {
            await writeFile(
              receipt,
              JSON.stringify({
                bootId: "rbt_ordinary_host_crash",
                processIdentities: [],
                termination: "proven",
                unconfirmedScopes: [],
              }),
              "utf8",
            );
            await terminate(mode);
          });
          return child;
        });

        try {
          await fixture.supervisor.start();
          expect(childrenOf(fixture, "postgresql")).toHaveLength(1);
          expect(childrenOf(fixture, "runner")).toHaveLength(1);
          if (contained) {
            const observed = observeStatus(fixture.supervisor);
            childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
            await waitForRecovery(fixture, observed);
            expect(childrenOf(fixture, "host")).toHaveLength(2);
          } else {
            expect(childrenOf(fixture, "host")).toHaveLength(1);
          }
          expect(fixture.processes.kills).not.toContain("runner:SIGTERM");
          expect(onContainedBoot).not.toHaveBeenCalled();
          expect(onUncontainedBoot).not.toHaveBeenCalled();
          await fixture.supervisor.stop();
        } finally {
          await rm(runnerDirectory, { recursive: true, force: true });
        }
      },
    );

    it("tells this computer's own Runner the app version, which the Home lists and compares", async () => {
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        appVersion: "0.1.430-insider",
      });
      await fixture.supervisor.start();
      expect(specsOf(fixture, "runner")[0]!.environment.OPENSTEER_APP_VERSION).toBe(
        "0.1.430-insider",
      );
      // The Host never hears it: only the Runner reports a version.
      expect(specsOf(fixture, "host")[0]!.environment.OPENSTEER_APP_VERSION).toBeUndefined();
    });

    it("restarts only a crashed Host, on its pinned origin and credentials, while the Runner keeps running", async () => {
      const fixture = supervisorFixture(null);
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);
      const firstHostSpec = specsOf(fixture, "host")[0]!;
      const runnerSpec = specsOf(fixture, "runner")[0]!;
      // A rename while running is durable; restarting the Host must not revert it.
      const running = fixture.files.manifest!;
      fixture.files.manifest = {
        ...running,
        name: "Renamed computer",
        revision: running.revision + 1,
      };

      childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
      await waitForRecovery(fixture, observed);

      // Failure mode: the Runner, its browser bridge, computer use, PostgreSQL or
      // messaging are torn down with the Host, losing every Run.
      expect(childrenOf(fixture, "host")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      expect(childrenOf(fixture, "postgresql")).toHaveLength(1);
      expect(childrenOf(fixture, "messaging")).toHaveLength(1);
      expect(fixture.processes.kills).toEqual([]);
      expect(fixture.localRuntimes.startBrowser).toHaveBeenCalledOnce();
      expect(fixture.browsers[0]!.stop).not.toHaveBeenCalled();
      expect(fixture.computerUse.stopForSlot).not.toHaveBeenCalled();
      expect(observed.every(({ components }) => components.runner.state === "ready")).toBe(true);

      // Failure mode: the new Host comes up somewhere the running Runner does not
      // reach, or with credentials that do not match the database and messaging.
      const secondHostSpec = specsOf(fixture, "host")[1]!;
      expect(secondHostSpec.environment).toEqual({
        ...firstHostSpec.environment,
        OPENSTEER_DEPLOYMENT_NAME: "Renamed computer",
      });
      expect(runnerSpec.environment.OPENSTEER_HOST_URL).toBe(
        secondHostSpec.environment.OPENSTEER_CANONICAL_ORIGIN,
      );
      const { OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: firstClaim, ...firstSecrets } =
        firstHostSpec.secretInput!;
      const { OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: secondClaim, ...secondSecrets } =
        secondHostSpec.secretInput!;
      expect(secondSecrets).toEqual(firstSecrets);

      // Failure mode: the supervisor keeps the dead Host's owner claim or runtime
      // record, so owner recovery spends a capability the new Host never held.
      expect(secondClaim).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(secondClaim).not.toBe(firstClaim);
      expect(fixture.host.bootstrap).toHaveBeenLastCalledWith(
        secondHostSpec.environment.OPENSTEER_CANONICAL_ORIGIN,
        expect.objectContaining({ name: "Renamed computer" }),
        secondClaim,
        expect.any(AbortSignal),
      );
      expect(fixture.supervisor.ownsHostSession({ access: "owner" })).toBe(true);
      await expect(fixture.supervisor.recoverOwnerSession({ access: "owner" })).resolves.toBe(true);
      expect(fixture.host.claimOwner).toHaveBeenLastCalledWith(
        secondHostSpec.environment.OPENSTEER_CANONICAL_ORIGIN,
        expect.any(Object),
        secondClaim,
        expect.any(AbortSignal),
      );
      await expect(fixture.supervisor.current()).resolves.toMatchObject({
        localOrigin: secondHostSpec.environment.OPENSTEER_CANONICAL_ORIGIN,
        state: "ready",
      });
      // The authority is unchanged, so the Deployment is not re-selected over
      // whatever the person chose since.
      expect(fixture.catalog.upsertAndSelect).toHaveBeenCalledOnce();

      // Failure mode: ready is published before the running Runner and messaging
      // re-attached to the new Host.
      expect(fixture.host.waitForRunner).toHaveBeenCalledTimes(2);
      expect(fixture.host.waitForMessaging).toHaveBeenCalledTimes(2);

      // Failure mode: the outage is invisible, or the Deployment never returns
      // to ready.
      const crashed = observed.findIndex(
        ({ components, state }) => state === "degraded" && components.host.state === "degraded",
      );
      const restarting = observed.findIndex(
        ({ components, state }) => state === "degraded" && components.host.state === "starting",
      );
      expect(crashed).toBeGreaterThanOrEqual(0);
      expect(observed[crashed]?.issue).toMatchObject({
        code: "host-unavailable",
        component: "host",
      });
      expect(restarting).toBeGreaterThan(crashed);
      expect(fixture.supervisor.status).toMatchObject({
        issue: null,
        state: "ready",
        step: "ready",
      });
      await fixture.supervisor.stop();
    });

    it("keeps recovering Host crashes past the old budget and retains siblings", async () => {
      const fixture = supervisorFixture(null);
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);
      for (let iteration = 1; iteration <= 5; iteration += 1) {
        const host = childrenOf(fixture, "host").at(-1)!;
        host.stderr.write("signal: killed\n");
        host.stderr.end();
        host.emit("exit", 1, null);
        await vi.waitFor(
          () => {
            expect(childrenOf(fixture, "host")).toHaveLength(iteration + 1);
            expect(fixture.supervisor.status.state).toBe("ready");
          },
          { interval: 5 },
        );
      }
      expect(
        observed.some(
          ({ issue }) =>
            issue?.detail === "Opensteer stopped unexpectedly. Trying again in 1 second.",
        ),
      ).toBe(true);
      expect(fixture.logs).toContainEqual(
        expect.objectContaining({ component: "host", error: "exit 1", output: "signal: killed" }),
      );
      expect(childrenOf(fixture, "postgresql")).toHaveLength(1);
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      expect(fixture.processes.kills).toEqual([]);
      await fixture.supervisor.stop();
    });

    it("restarts the whole stack when the Runner crashes", async () => {
      const fixture = supervisorFixture(null);
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);

      childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);
      await waitForRecovery(fixture, observed);

      expect(fixture.processes.kills).toEqual([
        "messaging:SIGTERM",
        "host:SIGTERM",
        "postgresql:SIGTERM",
      ]);
      expect(childrenOf(fixture, "host")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(2);
      await fixture.supervisor.stop();
    });

    it("replaces a crashed PostgreSQL and its Host while the Runner keeps running", async () => {
      const fixture = supervisorFixture(null);
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);

      childrenOf(fixture, "postgresql")[0]!.emit("exit", 1, null);
      await waitForRecovery(fixture, observed);

      // Failure mode: agents at work are stopped for a database they never talk to.
      expect(fixture.processes.kills).toEqual(["host:SIGTERM"]);
      expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
      expect(childrenOf(fixture, "host")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      expect(childrenOf(fixture, "messaging")).toHaveLength(1);
      expect(fixture.browsers[0]!.stop).not.toHaveBeenCalled();
      expect(fixture.host.waitForRunner).toHaveBeenCalledTimes(2);
      await fixture.supervisor.stop();
    });

    /** Answers each check of a running PostgreSQL as `pg_isready` would, until it is replaced. */
    const checksAnswer = (fixture: SupervisorFixture, code: () => number) => {
      const run = fixture.processes.run.bind(fixture.processes);
      const checks = vi.fn(code);
      vi.spyOn(fixture.processes, "run").mockImplementation(async (spec) => {
        const result = await run(spec);
        return spec.executable.endsWith("/pg-isready") &&
          childrenOf(fixture, "postgresql").length === 1
          ? { ...result, code: checks() }
          : result;
      });
      return checks;
    };

    it.each([
      ["refuses connections and waits for the Host, as after a stray SIGTERM", true, ["SIGTERM"]],
      ["answers nothing, not even its stop", false, ["SIGTERM", "SIGKILL"]],
    ])("ends and replaces a PostgreSQL that %s", async (_case, stops, signals) => {
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        databaseCheckMs: 2,
      });
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);
      const [postgres] = childrenOf(fixture, "postgresql");
      if (!stops) postgres!.ignoresGracefulStop = true;

      // Failure mode: it never exits, so neither does the Host, and nothing restarts either.
      checksAnswer(fixture, () => 1);
      await waitForRecovery(fixture, observed);

      expect(fixture.processes.kills).toEqual([
        ...signals.map((signal) => `postgresql:${signal}`),
        "host:SIGTERM",
      ]);
      expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
      expect(childrenOf(fixture, "host")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      await fixture.supervisor.stop();
    });

    it("leaves a PostgreSQL alone that misses a check now and then", async () => {
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        databaseCheckMs: 1,
      });
      await fixture.supervisor.start();
      let check = 0;
      const checks = checksAnswer(fixture, () => (++check % 3 === 0 ? 0 : 2));
      await vi.waitFor(() => expect(checks.mock.calls.length).toBeGreaterThan(12));
      expect(fixture.processes.kills).toEqual([]);
      expect(fixture.supervisor.status.state).toBe("ready");
      await fixture.supervisor.stop();
    });

    it("leaves a healthy PostgreSQL alone however often a busy computer is late with the check", async () => {
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        databaseCheckMs: 1,
      });
      await fixture.supervisor.start();
      let checks = 0;
      let refuses = false;
      const run = fixture.processes.run.bind(fixture.processes);
      vi.spyOn(fixture.processes, "run").mockImplementation(async (spec, options) => {
        if (childrenOf(fixture, "postgresql").length > 1) return run(spec, options);
        checks += 1;
        if (!refuses) throw new PersonalProcessTimeoutError(options!.timeoutMs);
        return { ...(await run(spec, options)), code: 1 };
      });

      // Failure mode: a computer with no time for the check loses the database it still has.
      await vi.waitFor(() => expect(checks).toBeGreaterThan(12));
      expect(fixture.processes.kills).toEqual([]);
      expect(fixture.supervisor.status.state).toBe("ready");

      // What PostgreSQL itself says still counts, once there is time to hear it.
      const observed = observeStatus(fixture.supervisor);
      refuses = true;
      await waitForRecovery(fixture, observed);
      expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
      await fixture.supervisor.stop();
    });

    it("keeps the Runner though a busy computer answers a check too late while PostgreSQL returns", async () => {
      const fixture = supervisorFixture(null);
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);
      vi.spyOn(fixture.processes, "run").mockRejectedValueOnce(
        new PersonalProcessTimeoutError(10_000),
      );

      childrenOf(fixture, "postgresql")[0]!.emit("exit", 0, null);
      await waitForRecovery(fixture, observed);

      expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      await fixture.supervisor.stop();
    });

    it("restarts the whole stack when PostgreSQL does not come back by itself", async () => {
      let taken = false;
      const fixture = supervisorFixture(null, undefined, undefined, {
        assertAvailable: async (_port, component) => {
          if (component !== "postgresql" || !taken) return;
          taken = false;
          throw new Error("the port is still in use");
        },
      });
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);

      taken = true;
      childrenOf(fixture, "postgresql")[0]!.emit("exit", 1, null);
      await waitForRecovery(fixture, observed);

      expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(2);
      await fixture.supervisor.stop();
    });

    it("stops PostgreSQL by its fast shutdown, and no other service", async () => {
      const fixture = supervisorFixture(null);
      await fixture.supervisor.start();
      const interrupted = fixture.processes.specs.filter((spec) => spec.gracefulInterrupt);
      expect(interrupted).toHaveLength(1);
      expect(interrupted[0]!.executable.endsWith("/postgres")).toBe(true);
      await fixture.supervisor.stop();
    });

    it("retries only the Host when a restarted Host fails transient readiness", async () => {
      const fixture = supervisorFixture(null);
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);
      fixture.host.waitForHost.mockRejectedValueOnce(new Error("host refused readiness"));

      childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
      await waitForRecovery(fixture, observed);

      expect(fixture.processes.kills).toEqual(["host:SIGTERM"]);
      expect(childrenOf(fixture, "host")).toHaveLength(3);
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      expect(observed.some(({ state }) => state === "repair-required")).toBe(false);
      expect(fixture.supervisor.ownsHostSession({ access: "owner" })).toBe(true);
      await fixture.supervisor.stop();
    });

    it("keeps recovering when a restarted Host prints words that name permanent failures", async () => {
      const fixture = supervisorFixture(null);
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);
      fixture.host.waitForHost.mockImplementationOnce(() => new Promise(() => undefined));

      childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
      await vi.waitFor(() => expect(childrenOf(fixture, "host")).toHaveLength(2), { interval: 5 });
      const restarted = childrenOf(fixture, "host")[1]!;
      restarted.stderr.write(
        "Error: ENOENT: no such file; digest incompatible; corrupt protected storage\n",
      );
      restarted.stderr.end();
      restarted.emit("exit", 1, null);

      // Failure mode: recovery reads the child's words as a permanent failure,
      // stops the whole stack and never restarts it.
      await waitForRecovery(fixture, observed);
      expect(childrenOf(fixture, "host")).toHaveLength(3);
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      expect(
        observed.some(({ state }) => state === "repair-required" || state === "update-required"),
      ).toBe(false);
      await fixture.supervisor.stop();
    });

    it("stops blind restarts when the release or the keychain cannot be used", async () => {
      const tampered = supervisorFixture(null);
      await tampered.supervisor.start();
      tampered.release.mockRejectedValueOnce(
        new PersonalRuntimeReleaseError(
          "tampered",
          "Personal runtime artifact host failed release verification.",
        ),
      );
      childrenOf(tampered, "runner")[0]!.emit("exit", 1, null);
      await vi.waitFor(
        () =>
          expect(tampered.supervisor.status).toMatchObject({
            canStart: true,
            issue: { code: "release-tampered", component: "desktop" },
            state: "repair-required",
          }),
        { interval: 5 },
      );
      const launches = tampered.processes.specs.length;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      expect(tampered.processes.specs).toHaveLength(launches);

      const storage = supervisorFixture(null);
      await storage.supervisor.start();
      storage.credentials.ensure.mockRejectedValueOnce(
        new ProtectedStorageUnavailableError(
          "Personal deployment secret store cannot be decrypted.",
        ),
      );
      childrenOf(storage, "runner")[0]!.emit("exit", 1, null);
      await vi.waitFor(
        () =>
          expect(storage.supervisor.status).toMatchObject({
            issue: { code: "protected-storage-unavailable", component: "desktop" },
            state: "repair-required",
          }),
        { interval: 5 },
      );
      const storageLaunches = storage.processes.specs.length;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      expect(storage.processes.specs).toHaveLength(storageLaunches);

      const older = supervisorFixture(null);
      await older.supervisor.start();
      older.release.mockRejectedValueOnce(
        new PersonalRuntimeReleaseError(
          "incompatible",
          "Personal runtime release manifest is incompatible with this Desktop.",
        ),
      );
      childrenOf(older, "runner")[0]!.emit("exit", 1, null);
      await vi.waitFor(
        () =>
          expect(older.supervisor.status).toMatchObject({
            issue: { code: "release-incompatible", repairAction: "install-compatible-release" },
            state: "update-required",
          }),
        { interval: 5 },
      );
    });

    it("stops blind restarts on protected state it cannot read, and names it for what it is", async () => {
      const fixture = supervisorFixture(null);
      await fixture.supervisor.start();
      fixture.credentials.ensure.mockRejectedValueOnce(
        new ProtectedStateUnreadableError("Personal deployment secret store is corrupt."),
      );
      childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);

      // Failure mode: recovery retries a corrupt secret store forever, or
      // sends the person to the Keychain or to permissions for it.
      await vi.waitFor(
        () =>
          expect(fixture.supervisor.status).toMatchObject({
            canStart: true,
            issue: {
              code: "protected-state-unreadable",
              component: "desktop",
              detail: "Personal deployment secret store is corrupt.",
              repairAction: "open-diagnostics",
            },
            state: "repair-required",
          }),
        { interval: 5 },
      );
      const launches = fixture.processes.specs.length;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      expect(fixture.processes.specs).toHaveLength(launches);

      const first = supervisorFixture(null);
      first.credentials.ensure.mockRejectedValueOnce(
        new ProtectedStateUnreadableError("Personal deployment secret store is corrupt."),
      );
      await expect(first.supervisor.start()).rejects.toThrow(/corrupt/u);
      expect(first.supervisor.status).toMatchObject({
        issue: { code: "protected-state-unreadable", repairAction: "open-diagnostics" },
        state: "repair-required",
      });
    });

    it("starts again though the Runner before left no proof that it stopped", async () => {
      // On a busy computer a Runner can need longer to stop than it is given, and is ended.
      let taken = false;
      const fixture = supervisorFixture(
        null,
        undefined,
        undefined,
        {
          assertAvailable: async (_port, component) => {
            if (component !== "postgresql" || !taken) return;
            taken = false;
            throw new Error("the port is still in use");
          },
        },
        {
          agentsStoppedSince: () => null,
          readRunnerBootReceipt: async () =>
            JSON.stringify({ earlierBootsContained: true, port: 1, token: randomUUID() }),
        },
      );
      await fixture.supervisor.start();
      const observed = observeStatus(fixture.supervisor);

      // PostgreSQL does not come back by itself, so the whole stack restarts, the Runner too.
      taken = true;
      childrenOf(fixture, "postgresql")[0]!.emit("exit", 1, null);
      // Failure mode: every retry asks for that proof again and gives up before it starts
      // anything, until the person presses Try again, which does not ask.
      // Looking for what that Runner left reads this computer's real processes.
      await waitForRecovery(fixture, observed, 4_000);
      expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(2);
    });

    it("keeps recovering through plain disk errors reading the release or the secrets", async () => {
      for (const [source, code] of [
        ["release", "EMFILE"],
        ["release", "EIO"],
        ["credentials", "ENOSPC"],
        ["credentials", "EIO"],
      ] as const) {
        const fixture = supervisorFixture(null);
        await fixture.supervisor.start();
        const observed = observeStatus(fixture.supervisor);
        if (source === "release") fixture.release.mockRejectedValueOnce(diskError(code));
        else fixture.credentials.ensure.mockRejectedValueOnce(diskError(code));

        childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);
        await waitForRecovery(fixture, observed);

        // Failure mode: a file-system fault that can pass (too many open
        // files, a full or failing disk) is taken for a broken release or an
        // unavailable keychain, so recovery stops for good and the person is
        // told to reinstall or restore permissions.
        expect(childrenOf(fixture, "runner"), `${source} ${code}`).toHaveLength(2);
        expect(
          observed.some(({ state }) => state === "repair-required" || state === "update-required"),
          `${source} ${code}`,
        ).toBe(false);
        // Retried after a backoff, with the error named on the crashed service.
        expect(
          observed.some(
            ({ issue }) =>
              issue?.code === "runner-unavailable" &&
              issue.detail.includes(code) &&
              issue.detail.includes("Trying again in"),
          ),
          `${source} ${code}`,
        ).toBe(true);
        await fixture.supervisor.stop();
      }
    });

    it("keeps recovering later crashes after Try again outlived a recovery that gave up", async () => {
      const loopbackPorts = {
        assertAvailable: vi.fn<PersonalLoopbackPortPort["assertAvailable"]>(async () => undefined),
      };
      const fixture = supervisorFixture(null, undefined, undefined, loopbackPorts);
      await fixture.supervisor.start();
      const portCheck = deferred<void>();
      loopbackPorts.assertAvailable.mockImplementationOnce(() => portCheck.promise);
      const checks = loopbackPorts.assertAvailable.mock.calls.length;

      childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
      await vi.waitFor(
        () => expect(loopbackPorts.assertAvailable.mock.calls.length).toBe(checks + 1),
        { interval: 5 },
      );
      // Try again queues behind the restart, which then gives up on a taken port.
      const retry = fixture.supervisor.start();
      portCheck.reject(new PersonalPrivatePortUnavailableError("host"));
      await expect(retry).resolves.toMatchObject({ state: "ready" });

      // Failure mode: the abandoned restart cleared "keep running" after Try
      // again set it, so the next crash leaves a dead Host showing ready.
      const hosts = childrenOf(fixture, "host").length;
      const observed = observeStatus(fixture.supervisor);
      childrenOf(fixture, "host").at(-1)!.emit("exit", 1, null);
      await waitForRecovery(fixture, observed);
      expect(childrenOf(fixture, "host")).toHaveLength(hosts + 1);
      await fixture.supervisor.stop();
    });
  });

  it("retains an unconfirmed computer-use drain across repeated shutdown attempts", async () => {
    const withinGrace = deferred<boolean>();
    const settled = deferred<boolean>();
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () => ({
          settled: settled.promise,
          withinGrace: withinGrace.promise,
        }),
      },
    });
    await fixture.supervisor.start();

    const firstStop = fixture.supervisor.stop();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    withinGrace.resolve(false);
    await expect(firstStop).rejects.toThrow("Opensteer did not stop cleanly");
    expect(fixture.supervisor.status).toMatchObject({
      issue: { code: "shutdown-incomplete" },
      state: "repair-required",
    });

    await expect(fixture.supervisor.stop()).rejects.toThrow("Opensteer did not stop cleanly");
    expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce();
    expect(await fixture.supervisor.holdIdleForUpdate()).toBeNull();

    settled.resolve(true);
    await vi.waitFor(() => expect(fixture.supervisor.status.state).toBe("stopped"));
    const idle = await fixture.supervisor.holdIdleForUpdate();
    expect(idle?.current()).toBe(true);
    await idle?.release();
    await expect(fixture.supervisor.stop()).resolves.toBeUndefined();
  });

  it("brings Host back while keeping the replacement Runner behind the old cleanup", async () => {
    const oldWithinGrace = deferred<boolean>();
    const oldSettled = deferred<boolean>();
    let drains = 0;
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () =>
          drains++ === 0
            ? { settled: oldSettled.promise, withinGrace: oldWithinGrace.promise }
            : { settled: Promise.resolve(true), withinGrace: Promise.resolve(true) },
      },
    });
    await fixture.supervisor.start();

    const parked = fixture.supervisor.park();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    oldWithinGrace.resolve(false);
    await expect(parked).rejects.toThrow("Opensteer did not stop cleanly");

    const restarting = fixture.supervisor.start();
    await vi.waitFor(() =>
      expect(fixture.supervisor.status).toMatchObject({
        state: "degraded",
        issue: { code: "shutdown-incomplete", component: "runner" },
        components: {
          postgresql: { state: "ready" },
          host: { state: "ready" },
          runner: { state: "degraded" },
        },
      }),
    );
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();
    expect(specsOf(fixture, "host")).toHaveLength(2);
    expect(specsOf(fixture, "runner")).toHaveLength(1);

    oldSettled.resolve(true);
    await expect(restarting).resolves.toMatchObject({ state: "ready", issue: null });
    expect(specsOf(fixture, "host")).toHaveLength(2);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);
    expect(specsOf(fixture, "runner")).toHaveLength(2);
    expect(fixture.supervisor.status.state).toBe("ready");

    await fixture.supervisor.stop();
  });

  it("recovers the Host on a Runner crash without waiting for the bridge grace period", async () => {
    const settled = deferred<boolean>();
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      restartBackoffMs: 1,
    });
    fixture.computerUse.workerDisconnected.mockReturnValueOnce({
      settled: settled.promise,
      withinGrace: settled.promise,
    });
    await fixture.supervisor.start();
    childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);

    await vi.waitFor(() =>
      expect(fixture.supervisor.status.issue?.code).toBe("shutdown-incomplete"),
    );
    expect(specsOf(fixture, "host")).toHaveLength(2);
    expect(specsOf(fixture, "runner")).toHaveLength(1);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();

    settled.resolve(true);
    await vi.waitFor(() => expect(fixture.supervisor.status.state).toBe("ready"));
    expect(specsOf(fixture, "host")).toHaveLength(2);
    expect(specsOf(fixture, "runner")).toHaveLength(2);
    await fixture.supervisor.stop();
  });

  it("bounds a stalled restart and never treats the timeout as proof of cleanup", async () => {
    const settled = deferred<boolean>();
    const fixture = supervisorFixture(null);
    fixture.computerUse.workerDisconnected.mockReturnValueOnce({
      settled: settled.promise,
      withinGrace: Promise.resolve(false),
    });
    await fixture.supervisor.start();
    await expect(fixture.supervisor.park()).rejects.toThrow("did not stop cleanly");
    await expect(fixture.supervisor.start()).rejects.toThrow("Computer use is still closing");
    expect(fixture.supervisor.status).toMatchObject({
      state: "degraded",
      canStart: true,
      components: { host: { state: "ready" }, postgresql: { state: "ready" } },
    });
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();
    expect(specsOf(fixture, "runner")).toHaveLength(1);
    settled.resolve(true);
    await vi.waitFor(() =>
      expect(fixture.supervisor.status.issue?.code).toBe("runner-unavailable"),
    );
    expect(specsOf(fixture, "runner")).toHaveLength(1);
    await expect(fixture.supervisor.start()).resolves.toMatchObject({ state: "ready" });
    expect(specsOf(fixture, "runner")).toHaveLength(2);
    await fixture.supervisor.stop();
  });

  it("lets Stop overtake a restart waiting for retained computer-use cleanup", async () => {
    const withinGrace = deferred<boolean>();
    const settled = deferred<boolean>();
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () => ({
          settled: settled.promise,
          withinGrace: withinGrace.promise,
        }),
      },
    });
    await fixture.supervisor.start();

    const parked = fixture.supervisor.park();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    withinGrace.resolve(false);
    await expect(parked).rejects.toThrow("Opensteer did not stop cleanly");

    const restarting = fixture.supervisor.start().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(fixture.supervisor.status.issue?.component).toBe("runner"));
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();

    let stopFinished = false;
    const stopping = fixture.supervisor.stop().then(
      () => {
        stopFinished = true;
        return null;
      },
      (error: unknown) => {
        stopFinished = true;
        return error;
      },
    );
    await vi.waitFor(() => expect(stopFinished).toBe(true));
    expect(await stopping).toBeInstanceOf(Error);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();

    expect(await restarting).toBeInstanceOf(Error);
    settled.resolve(true);
    await vi.waitFor(() => expect(fixture.supervisor.status.state).toBe("stopped"));
    expect(specsOf(fixture, "runner")).toHaveLength(1);
  });

  it("lets a newer start replace a cleanup-blocked restart cancelled by Park", async () => {
    const withinGrace = deferred<boolean>();
    const settled = deferred<boolean>();
    let drains = 0;
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () =>
          drains++ === 0
            ? { settled: settled.promise, withinGrace: withinGrace.promise }
            : { settled: Promise.resolve(true), withinGrace: Promise.resolve(true) },
      },
    });
    await fixture.supervisor.start();

    const firstPark = fixture.supervisor.park();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    withinGrace.resolve(false);
    await expect(firstPark).rejects.toThrow("Opensteer did not stop cleanly");

    const cancelledRestart = fixture.supervisor.start().then(
      () => null,
      (error: unknown) => error,
    );
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();

    const cancellingPark = fixture.supervisor.park().then(
      () => null,
      (error: unknown) => error,
    );
    const replacement = fixture.supervisor.start();
    expect(await cancellingPark).toBeInstanceOf(Error);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();

    settled.resolve(true);
    expect(await cancelledRestart).toBeInstanceOf(Error);
    await expect(replacement).resolves.toMatchObject({ state: "ready" });
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);
    expect(specsOf(fixture, "runner")).toHaveLength(2);

    await fixture.supervisor.stop();
  });

  it("awaits exact computer-use settlement outside the mutation queue before agent-mode restart", async () => {
    const settled = deferred<boolean>();
    let drains = 0;
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () =>
          drains++ === 0
            ? { settled: settled.promise, withinGrace: Promise.resolve(false) }
            : { settled: Promise.resolve(true), withinGrace: Promise.resolve(true) },
      },
    });
    await fixture.supervisor.start();
    // The bridge lets each worker in by a token of its own.
    for (const token of ["d", "e"])
      fixture.computerUse.startForSlot.mockResolvedValueOnce({
        token: token.repeat(43),
        url: new URL("ws://127.0.0.1:7788/v1/computer-use"),
      });

    const restarting = fixture.supervisor.restartForAgentMode();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    expect(specsOf(fixture, "runner")).toHaveLength(1);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();

    settled.resolve(true);
    await expect(restarting).resolves.toBeUndefined();
    expect(specsOf(fixture, "runner")).toHaveLength(2);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);
    await fixture.supervisor.restartForAgentMode();
    expect(
      specsOf(fixture, "runner").map((spec) =>
        spec.secretInput?.OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN?.slice(0, 1),
      ),
    ).toEqual(["c", "d", "e"]);
    await fixture.supervisor.stop();
  });

  it.each(["host", "postgresql"] as const)(
    "restores the backend when %s exits while agent-mode cleanup times out",
    async (component) => {
      const settled = deferred<boolean>();
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        restartBackoffMs: 1,
      });
      fixture.computerUse.workerDisconnected.mockReturnValueOnce({
        settled: settled.promise,
        withinGrace: Promise.resolve(false),
      });
      await fixture.supervisor.start();
      const restarting = fixture.supervisor.restartForAgentMode();
      const failed = expect(restarting).rejects.toThrow("Computer use is still closing");
      await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
      childrenOf(fixture, component)[0]!.emit("exit", 1, null);
      await failed;
      expect(fixture.supervisor.status).toMatchObject({
        state: "degraded",
        issue: { code: "shutdown-incomplete", component: "runner" },
        components: {
          host: { state: "ready" },
          postgresql: { state: "ready" },
          runner: { state: "degraded" },
        },
      });
      expect(childrenOf(fixture, "host")).toHaveLength(2);
      expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();
      settled.resolve(true);
      await vi.waitFor(() =>
        expect(fixture.supervisor.status.issue?.code).toBe("runner-unavailable"),
      );
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      await expect(fixture.supervisor.start()).resolves.toMatchObject({ state: "ready" });
      expect(childrenOf(fixture, "runner")).toHaveLength(2);
      await fixture.supervisor.stop();
    },
  );

  it.each(["host", "postgresql"] as const)(
    "recovers one complete stack when %s exits during agent-mode cleanup",
    async (component) => {
      const settled = deferred<boolean>();
      let drains = 0;
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        computerUse: {
          workerDisconnected: () =>
            drains++ === 0
              ? { settled: settled.promise, withinGrace: Promise.resolve(false) }
              : { settled: Promise.resolve(true), withinGrace: Promise.resolve(true) },
        },
        restartBackoffMs: 1,
      });
      await fixture.supervisor.start();

      const restarting = fixture.supervisor.restartForAgentMode();
      await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
      childrenOf(fixture, component)[0]!.emit("exit", 1, null);
      await new Promise((resolvePromise) => setImmediate(resolvePromise));
      settled.resolve(true);

      await expect(restarting).resolves.toBeUndefined();
      await vi.waitFor(() => expect(fixture.supervisor.status.state).toBe("ready"));
      expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
      expect(childrenOf(fixture, "host")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(2);
      expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);

      await fixture.supervisor.stop();
    },
  );

  it("does not spawn PostgreSQL after Park supersedes recovery database inspection", async () => {
    const settled = deferred<boolean>();
    let drains = 0;
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () =>
          drains++ === 0
            ? { settled: settled.promise, withinGrace: Promise.resolve(false) }
            : { settled: Promise.resolve(true), withinGrace: Promise.resolve(true) },
      },
      restartBackoffMs: 1,
    });
    await fixture.supervisor.start();
    const inspection = deferred<"initialized">();
    const inspectDatabase = vi
      .spyOn(fixture.files, "inspectDatabase")
      .mockReturnValueOnce(inspection.promise);

    const restarting = fixture.supervisor.restartForAgentMode();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
    settled.resolve(true);
    await vi.waitFor(() => expect(inspectDatabase).toHaveBeenCalledOnce());

    const parked = fixture.supervisor.park();
    inspection.resolve("initialized");
    await expect(restarting).resolves.toBeUndefined();
    await expect(parked).resolves.toBeUndefined();
    expect(childrenOf(fixture, "postgresql")).toHaveLength(1);
    expect(fixture.supervisor.status.state).toBe("stopped");
  });

  it("does not spawn a Host after a newer Start supersedes deferred extension setup", async () => {
    const settled = deferred<boolean>();
    const staleExtension = deferred<string | null>();
    const replacementExtension = deferred<string | null>();
    let drains = 0;
    let extensionCalls = 0;
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () =>
          drains++ === 0
            ? { settled: settled.promise, withinGrace: Promise.resolve(false) }
            : { settled: Promise.resolve(true), withinGrace: Promise.resolve(true) },
      },
      restartBackoffMs: 1,
      syncExtensionDirectory: async () => {
        extensionCalls += 1;
        if (extensionCalls === 1) return null;
        if (extensionCalls === 2) return staleExtension.promise;
        return replacementExtension.promise;
      },
    });
    await fixture.supervisor.start();

    const restarting = fixture.supervisor.restartForAgentMode();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
    settled.resolve(true);
    await vi.waitFor(() => expect(extensionCalls).toBe(2));

    const replacement = fixture.supervisor.start();
    staleExtension.resolve(null);
    await expect(restarting).rejects.toThrow("superseded by a newer Personal start");
    await vi.waitFor(() => expect(extensionCalls).toBe(3));
    expect(childrenOf(fixture, "host")).toHaveLength(1);

    replacementExtension.resolve(null);
    await expect(replacement).resolves.toMatchObject({ state: "ready" });
    expect(childrenOf(fixture, "host")).toHaveLength(2);
    await fixture.supervisor.stop();
  });

  it.each([true, false])(
    "requires a verified replacement Runner after Host loss during agent-mode boot: %s",
    async (replacementContained) => {
      const stoppedSince = "2026-12-12T01:45:00.000Z";
      const onContainedBoot = vi.fn();
      const onUncontainedBoot = vi.fn();
      const runnerDirectory = await mkdtemp(path.join(tmpdir(), "opensteer-agent-mode-boot-"));
      const fixture = supervisorFixture(
        deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
        undefined,
        undefined,
        undefined,
        {
          agentsStoppedSince: () => stoppedSince,
          onContainedBoot,
          onUncontainedBoot,
          restartBackoffMs: 1,
        },
      );
      Object.assign(fixture.files.paths, { runnerDataDirectory: runnerDirectory });
      const secondRunner = deferred<string>();
      const thirdRunner = deferred<string>();
      const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
      let runnerIndex = 0;
      vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
        const child = originalSpawn(spec);
        if (spec.component !== "runner") return child;
        runnerIndex += 1;
        const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT!;
        const terminate = child.terminate.bind(child);
        vi.spyOn(child, "terminate").mockImplementation(async (mode) => {
          await mkdir(path.dirname(receipt), { recursive: true });
          await writeFile(
            receipt,
            JSON.stringify({
              bootId: `rbt_agent_mode_${runnerIndex}`,
              processIdentities: [],
              termination: "proven",
              unconfirmedScopes: [],
            }),
            "utf8",
          );
          await terminate(mode);
        });
        if (runnerIndex === 1) {
          void mkdir(path.dirname(receipt), { recursive: true }).then(() =>
            writeFile(
              receipt,
              JSON.stringify({
                port: 43210,
                token: crypto.randomUUID(),
                earlierBootsContained: true,
              }),
              "utf8",
            ),
          );
        } else if (runnerIndex === 2) {
          secondRunner.resolve(receipt);
        } else if (runnerIndex === 3) {
          thirdRunner.resolve(receipt);
        }
        return child;
      });

      try {
        await fixture.supervisor.start();
        await vi.waitFor(() =>
          expect(onContainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince),
        );
        onContainedBoot.mockClear();
        const observed = observeStatus(fixture.supervisor);

        let restartFinished = false;
        const restarting = fixture.supervisor.restartForAgentMode().finally(() => {
          restartFinished = true;
        });
        const secondReceipt = await secondRunner.promise;
        childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
        await writeFile(
          secondReceipt,
          JSON.stringify({
            port: 43211,
            token: crypto.randomUUID(),
            earlierBootsContained: false,
          }),
          "utf8",
        );

        const thirdReceipt = await thirdRunner.promise;
        await new Promise((resolvePromise) => setImmediate(resolvePromise));
        expect(restartFinished).toBe(false);
        expect(onContainedBoot).not.toHaveBeenCalled();
        expect(onUncontainedBoot).not.toHaveBeenCalled();
        expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
        expect(childrenOf(fixture, "host")).toHaveLength(2);
        expect(childrenOf(fixture, "runner")).toHaveLength(3);
        expect(observed.some(({ state }) => state === "ready")).toBe(false);

        await writeFile(
          thirdReceipt,
          JSON.stringify({
            port: 43212,
            token: crypto.randomUUID(),
            earlierBootsContained: replacementContained,
          }),
          "utf8",
        );
        if (replacementContained) {
          await expect(restarting).resolves.toBeUndefined();
          await vi.waitFor(() =>
            expect(onContainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince),
          );
          expect(onUncontainedBoot).not.toHaveBeenCalled();
          expect(fixture.supervisor.status.state).toBe("ready");
          expect(observed.some(({ state }) => state === "ready")).toBe(true);
        } else {
          await expect(restarting).rejects.toThrow(
            "Couldn't confirm that one task on this computer stopped.",
          );
          await vi.waitFor(() =>
            expect(onUncontainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince),
          );
          expect(onContainedBoot).not.toHaveBeenCalled();
          expect(fixture.supervisor.status.state).toBe("degraded");
          expect(observed.some(({ state }) => state === "ready")).toBe(false);
        }
        await fixture.supervisor.stop();
      } finally {
        await rm(runnerDirectory, { recursive: true, force: true });
      }
    },
  );

  it("rejects agent-mode restart when Host-loss recovery has a permanent port failure", async () => {
    const stoppedSince = "2026-12-12T01:55:00.000Z";
    const onContainedBoot = vi.fn();
    const onUncontainedBoot = vi.fn();
    const runnerDirectory = await mkdtemp(path.join(tmpdir(), "opensteer-agent-port-failure-"));
    let portChecks = 0;
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
      undefined,
      undefined,
      {
        assertAvailable: async (_port, component) => {
          portChecks += 1;
          if (portChecks > 2) throw new PersonalPrivatePortUnavailableError(component);
        },
      },
      {
        agentsStoppedSince: () => stoppedSince,
        onContainedBoot,
        onUncontainedBoot,
        restartBackoffMs: 1,
      },
    );
    Object.assign(fixture.files.paths, { runnerDataDirectory: runnerDirectory });
    const secondRunner = deferred<string>();
    const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
    let runnerIndex = 0;
    vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
      const child = originalSpawn(spec);
      if (spec.component !== "runner") return child;
      runnerIndex += 1;
      const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT!;
      const terminate = child.terminate.bind(child);
      vi.spyOn(child, "terminate").mockImplementation(async (mode) => {
        await mkdir(path.dirname(receipt), { recursive: true });
        await writeFile(
          receipt,
          JSON.stringify({
            bootId: `rbt_port_failure_${runnerIndex}`,
            processIdentities: [],
            termination: "proven",
            unconfirmedScopes: [],
          }),
          "utf8",
        );
        await terminate(mode);
      });
      if (runnerIndex === 1) {
        mkdirSync(path.dirname(receipt), { recursive: true });
        writeFileSync(
          receipt,
          JSON.stringify({
            port: 43215,
            token: crypto.randomUUID(),
            earlierBootsContained: true,
          }),
          "utf8",
        );
      } else if (runnerIndex === 2) {
        secondRunner.resolve(receipt);
      }
      return child;
    });

    try {
      await fixture.supervisor.start();
      await vi.waitFor(() => expect(onContainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince));
      onContainedBoot.mockClear();
      const observed = observeStatus(fixture.supervisor);

      const restarting = fixture.supervisor.restartForAgentMode();
      const secondReceipt = await secondRunner.promise;
      childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
      await writeFile(
        secondReceipt,
        JSON.stringify({
          port: 43216,
          token: crypto.randomUUID(),
          earlierBootsContained: true,
        }),
        "utf8",
      );

      await expect(restarting).rejects.toThrow("loopback port is already in use");
      expect(fixture.supervisor.status.state).toBe("repair-required");
      expect(observed.some(({ state }) => state === "ready")).toBe(false);
      expect(onContainedBoot).not.toHaveBeenCalled();
      expect(onUncontainedBoot).not.toHaveBeenCalled();
      expect(childrenOf(fixture, "postgresql")).toHaveLength(1);
      expect(childrenOf(fixture, "host")).toHaveLength(1);
      expect(childrenOf(fixture, "runner")).toHaveLength(2);
      await fixture.supervisor.stop();
    } finally {
      await rm(runnerDirectory, { recursive: true, force: true });
    }
  });

  it("rejects a superseded agent restart until the newer stopped-mode Start proves containment", async () => {
    const stoppedSince = "2026-12-12T02:00:00.000Z";
    const onContainedBoot = vi.fn();
    const onUncontainedBoot = vi.fn();
    const runnerDirectory = await mkdtemp(path.join(tmpdir(), "opensteer-superseded-boot-"));
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
      undefined,
      undefined,
      undefined,
      {
        agentsStoppedSince: () => stoppedSince,
        onContainedBoot,
        onUncontainedBoot,
      },
    );
    Object.assign(fixture.files.paths, { runnerDataDirectory: runnerDirectory });
    const secondRunner = deferred<string>();
    const thirdRunner = deferred<string>();
    const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
    let runnerIndex = 0;
    vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
      const child = originalSpawn(spec);
      if (spec.component !== "runner") return child;
      runnerIndex += 1;
      const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT!;
      const terminate = child.terminate.bind(child);
      vi.spyOn(child, "terminate").mockImplementation(async (mode) => {
        await mkdir(path.dirname(receipt), { recursive: true });
        await writeFile(
          receipt,
          JSON.stringify({
            bootId: `rbt_superseded_${runnerIndex}`,
            processIdentities: [],
            termination: "proven",
            unconfirmedScopes: [],
          }),
          "utf8",
        );
        await terminate(mode);
      });
      if (runnerIndex === 1) {
        void mkdir(path.dirname(receipt), { recursive: true }).then(() =>
          writeFile(
            receipt,
            JSON.stringify({
              port: 43220,
              token: crypto.randomUUID(),
              earlierBootsContained: true,
            }),
            "utf8",
          ),
        );
      } else if (runnerIndex === 2) {
        secondRunner.resolve(receipt);
      } else if (runnerIndex === 3) {
        thirdRunner.resolve(receipt);
      }
      return child;
    });

    try {
      await fixture.supervisor.start();
      await vi.waitFor(() => expect(onContainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince));
      onContainedBoot.mockClear();

      const restarting = fixture.supervisor.restartForAgentMode();
      await secondRunner.promise;
      let replacementFinished = false;
      const replacement = fixture.supervisor.start().finally(() => {
        replacementFinished = true;
      });

      // The newer start does not wait for this Runner's proof: its own Runner gives one.
      await expect(restarting).rejects.toThrow("superseded by a newer Personal start");
      const thirdReceipt = await thirdRunner.promise;
      await new Promise((resolvePromise) => setImmediate(resolvePromise));
      expect(replacementFinished).toBe(false);
      expect(onContainedBoot).not.toHaveBeenCalled();
      expect(onUncontainedBoot).not.toHaveBeenCalled();

      await writeFile(
        thirdReceipt,
        JSON.stringify({
          port: 43222,
          token: crypto.randomUUID(),
          earlierBootsContained: true,
        }),
        "utf8",
      );
      await expect(replacement).resolves.toMatchObject({ state: "ready" });
      await vi.waitFor(() => expect(onContainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince));
      await fixture.supervisor.stop();
    } finally {
      await rm(runnerDirectory, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    "gates automatic Runner-crash recovery on the saved-Stop receipt: %s",
    async (replacementContained) => {
      const stoppedSince = "2026-12-12T02:15:00.000Z";
      const onContainedBoot = vi.fn();
      const onUncontainedBoot = vi.fn();
      const runnerDirectory = await mkdtemp(path.join(tmpdir(), "opensteer-crash-boot-"));
      const fixture = supervisorFixture(
        deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
        undefined,
        undefined,
        undefined,
        {
          agentsStoppedSince: () => stoppedSince,
          onContainedBoot,
          onUncontainedBoot,
          restartBackoffMs: 1,
        },
      );
      Object.assign(fixture.files.paths, { runnerDataDirectory: runnerDirectory });
      const replacementRunner = deferred<string>();
      const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
      let runnerIndex = 0;
      vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
        const child = originalSpawn(spec);
        if (spec.component !== "runner") return child;
        runnerIndex += 1;
        const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT!;
        const terminate = child.terminate.bind(child);
        vi.spyOn(child, "terminate").mockImplementation(async (mode) => {
          await mkdir(path.dirname(receipt), { recursive: true });
          await writeFile(
            receipt,
            JSON.stringify({
              bootId: `rbt_crash_recovery_${runnerIndex}`,
              processIdentities: [],
              termination: "proven",
              unconfirmedScopes: [],
            }),
            "utf8",
          );
          await terminate(mode);
        });
        if (runnerIndex === 1) {
          mkdirSync(path.dirname(receipt), { recursive: true });
          writeFileSync(
            receipt,
            JSON.stringify({
              port: 43230,
              token: crypto.randomUUID(),
              earlierBootsContained: true,
            }),
            "utf8",
          );
        } else if (runnerIndex === 2) {
          replacementRunner.resolve(receipt);
        }
        return child;
      });

      try {
        await fixture.supervisor.start();
        await vi.waitFor(() =>
          expect(onContainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince),
        );
        onContainedBoot.mockClear();
        const observed = observeStatus(fixture.supervisor);

        childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);
        const replacementReceipt = await replacementRunner.promise;
        await new Promise((resolvePromise) => setImmediate(resolvePromise));
        expect(observed.some(({ state }) => state === "ready")).toBe(false);

        await writeFile(
          replacementReceipt,
          JSON.stringify({
            port: 43231,
            token: crypto.randomUUID(),
            earlierBootsContained: replacementContained,
          }),
          "utf8",
        );
        if (replacementContained) {
          await vi.waitFor(() => {
            expect(fixture.supervisor.status.state).toBe("ready");
            expect(onContainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince);
          });
          expect(onUncontainedBoot).not.toHaveBeenCalled();
          expect(observed.some(({ state }) => state === "ready")).toBe(true);
        } else {
          await vi.waitFor(() => {
            expect(fixture.supervisor.status.state).toBe("degraded");
            expect(onUncontainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince);
          });
          expect(onContainedBoot).not.toHaveBeenCalled();
          expect(observed.some(({ state }) => state === "ready")).toBe(false);
        }
        expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
        expect(childrenOf(fixture, "host")).toHaveLength(2);
        expect(childrenOf(fixture, "runner")).toHaveLength(2);
        await fixture.supervisor.stop();
      } finally {
        await rm(runnerDirectory, { recursive: true, force: true });
      }
    },
  );

  it("lets a queued Stop proceed when a live Runner's receipt read stalls", async () => {
    const stoppedSince = "2026-12-12T03:20:00.000Z";
    const readStarted = deferred<void>();
    const onUncontainedBoot = vi.fn();
    const fixture = supervisorFixture(
      deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
      undefined,
      undefined,
      undefined,
      {
        agentsStoppedSince: () => stoppedSince,
        onUncontainedBoot,
        readRunnerBootReceipt: async () => {
          readStarted.resolve();
          return new Promise<string>(() => undefined);
        },
      },
    );

    const starting = fixture.supervisor.start();
    await readStarted.promise;
    const stopping = fixture.supervisor.stop();

    await expect(starting).resolves.not.toMatchObject({ state: "ready" });
    await expect(stopping).resolves.toBeUndefined();
    expect(onUncontainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince);
    expect(fixture.supervisor.status.state).toBe("stopped");
  });

  it.each([
    { outcome: "negative-receipt", scenario: "explicit" },
    { outcome: "runner-exit", scenario: "explicit" },
    { outcome: "late-positive-after-exit", scenario: "explicit" },
    { outcome: "negative-receipt", scenario: "recovery" },
    { outcome: "runner-exit", scenario: "recovery" },
    { outcome: "late-positive-after-exit", scenario: "recovery" },
  ] as const)(
    "revalidates a saved Stop during enrolled $scenario startup after $outcome",
    async ({ outcome, scenario }) => {
      const stoppedSince = "2026-12-12T02:30:00.000Z";
      let stoppedMode: string | null = null;
      const onContainedBoot = vi.fn();
      const onUncontainedBoot = vi.fn();
      const runnerDirectory = await mkdtemp(path.join(tmpdir(), "opensteer-mid-start-stop-"));
      const manifest = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
      const inspection = deferred<{
        readonly enrolled: true;
        readonly environmentId: EnvironmentId;
        readonly runnerId: RunnerId;
      }>();
      const latePositiveRead = deferred<string>();
      const targetReadStarted = deferred<void>();
      let receiptReads = 0;
      const targetRead = scenario === "recovery" ? 2 : 1;
      let inspectionCalls = 0;
      const fixture = supervisorFixture(manifest, undefined, undefined, undefined, {
        agentsStoppedSince: () => stoppedMode,
        inspectRunnerIdentity: async () => {
          inspectionCalls += 1;
          if (
            (scenario === "explicit" && inspectionCalls === 1) ||
            (scenario === "recovery" && inspectionCalls === 2)
          )
            return inspection.promise;
          return {
            enrolled: true,
            environmentId: manifest.environmentId,
            runnerId: manifest.runnerId,
          };
        },
        onContainedBoot,
        onUncontainedBoot,
        ...(outcome === "late-positive-after-exit"
          ? {
              readRunnerBootReceipt: async () => {
                receiptReads += 1;
                if (receiptReads < targetRead) {
                  return JSON.stringify({
                    port: 43240,
                    token: crypto.randomUUID(),
                    earlierBootsContained: true,
                  });
                }
                targetReadStarted.resolve();
                return latePositiveRead.promise;
              },
            }
          : {}),
        restartBackoffMs: 1,
      });
      Object.assign(fixture.files.paths, { runnerDataDirectory: runnerDirectory });
      const stoppedRunner = deferred<string>();
      const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
      let runnerIndex = 0;
      vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
        const child = originalSpawn(spec);
        if (spec.component !== "runner") return child;
        runnerIndex += 1;
        const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT!;
        const terminate = child.terminate.bind(child);
        vi.spyOn(child, "terminate").mockImplementation(async (mode) => {
          await mkdir(path.dirname(receipt), { recursive: true });
          await writeFile(
            receipt,
            JSON.stringify({
              bootId: `rbt_mid_start_stop_${runnerIndex}`,
              processIdentities: [],
              termination: "proven",
              unconfirmedScopes: [],
            }),
            "utf8",
          );
          await terminate(mode);
        });
        if (scenario === "recovery" && runnerIndex === 1) {
          mkdirSync(path.dirname(receipt), { recursive: true });
          writeFileSync(
            receipt,
            JSON.stringify({
              port: 43240,
              token: crypto.randomUUID(),
              earlierBootsContained: true,
            }),
            "utf8",
          );
        } else {
          stoppedRunner.resolve(receipt);
        }
        return child;
      });

      try {
        let starting: Promise<DesktopPersonalDeploymentStatus> | undefined;
        if (scenario === "explicit") {
          starting = fixture.supervisor.start();
        } else {
          await fixture.supervisor.start();
          childrenOf(fixture, "runner")[0]!.emit("exit", 1, null);
        }
        await vi.waitFor(() => expect(inspectionCalls).toBe(scenario === "explicit" ? 1 : 2));
        const observed = observeStatus(fixture.supervisor);
        stoppedMode = stoppedSince;
        const queuedRestart = fixture.supervisor.restartForAgentMode();
        inspection.resolve({
          enrolled: true,
          environmentId: manifest.environmentId,
          runnerId: manifest.runnerId,
        });
        const receipt = await stoppedRunner.promise;
        if (outcome === "negative-receipt") {
          await mkdir(path.dirname(receipt), { recursive: true });
          await writeFile(
            receipt,
            JSON.stringify({
              port: 43241,
              token: crypto.randomUUID(),
              earlierBootsContained: false,
            }),
            "utf8",
          );
        } else {
          if (outcome === "late-positive-after-exit") await targetReadStarted.promise;
          const stoppedChild = childrenOf(fixture, "runner").at(-1)!;
          stoppedChild.emit("exit", 1, null);
          if (outcome === "late-positive-after-exit") {
            // `MemoryProcesses.children` is an audit log, not the live registry.
            // Cross the event-loop boundary so the supervisor's exit handlers
            // remove the exact child before the in-flight read finishes.
            await new Promise((resolvePromise) => setImmediate(resolvePromise));
            latePositiveRead.resolve(
              JSON.stringify({
                port: 43241,
                token: crypto.randomUUID(),
                earlierBootsContained: true,
              }),
            );
          }
        }

        if (starting) await expect(starting).rejects.toBeInstanceOf(Error);
        await vi.waitFor(() => {
          expect(fixture.supervisor.status.state).toBe("degraded");
          expect(onUncontainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince);
        });
        await expect(queuedRestart).resolves.toBeUndefined();
        expect(observed.some(({ state }) => state === "ready")).toBe(false);
        expect(onContainedBoot).not.toHaveBeenCalled();
        await fixture.supervisor.stop();
      } finally {
        await rm(runnerDirectory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { action: "park", component: "host" },
    { action: "stop", component: "postgresql" },
  ] as const)(
    "lets $action supersede $component recovery during agent-mode cleanup",
    async ({ action, component }) => {
      const settled = deferred<boolean>();
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        computerUse: {
          workerDisconnected: () => ({
            settled: settled.promise,
            withinGrace: Promise.resolve(false),
          }),
        },
        restartBackoffMs: 60_000,
      });
      await fixture.supervisor.start();

      const restarting = fixture.supervisor.restartForAgentMode();
      await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
      childrenOf(fixture, component)[0]!.emit("exit", 1, null);
      const superseding = action === "park" ? fixture.supervisor.park() : fixture.supervisor.stop();
      await expect(superseding).rejects.toThrow("Opensteer did not stop cleanly");

      settled.resolve(true);
      await expect(restarting).resolves.toBeUndefined();
      await vi.waitFor(() => expect(fixture.supervisor.status.state).toBe("stopped"));
      expect(childrenOf(fixture, "postgresql")).toHaveLength(1);
      expect(childrenOf(fixture, "host")).toHaveLength(1);
      expect(childrenOf(fixture, "runner")).toHaveLength(1);
      expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();
    },
  );

  it("lets explicit Start replace cleanup without confirming the superseded agent restart", async () => {
    const settled = deferred<boolean>();
    let drains = 0;
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () =>
          drains++ === 0
            ? { settled: settled.promise, withinGrace: Promise.resolve(false) }
            : { settled: Promise.resolve(true), withinGrace: Promise.resolve(true) },
      },
    });
    await fixture.supervisor.start();

    const restarting = fixture.supervisor.restartForAgentMode();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    let startFinished = false;
    const replacement = fixture.supervisor.start().finally(() => {
      startFinished = true;
    });
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
    expect(startFinished).toBe(false);
    expect(fixture.supervisor.status.state).toBe("degraded");
    expect(specsOf(fixture, "host")).toHaveLength(1);

    settled.resolve(true);
    await expect(restarting).rejects.toThrow("superseded by a newer Personal start");
    await expect(replacement).resolves.toMatchObject({ state: "ready" });
    expect(specsOf(fixture, "host")).toHaveLength(2);
    expect(specsOf(fixture, "runner")).toHaveLength(2);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledTimes(2);

    await fixture.supervisor.stop();
  });

  it("does not return cached ready when agent-mode cleanup is unsuccessful", async () => {
    const settled = deferred<boolean>();
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () => ({
          settled: settled.promise,
          withinGrace: Promise.resolve(false),
        }),
      },
    });
    await fixture.supervisor.start();

    const restarting = fixture.supervisor.restartForAgentMode();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    const replacement = fixture.supervisor.start();
    const replacementRejected = expect(replacement).rejects.toThrow(
      "previous computer-use worker did not confirm cleanup",
    );
    settled.resolve(false);

    await expect(restarting).rejects.toThrow("superseded by a newer Personal start");
    await replacementRejected;
    expect(fixture.supervisor.status.state).toBe("degraded");
    expect(specsOf(fixture, "host")).toHaveLength(1);
    expect(specsOf(fixture, "runner")).toHaveLength(1);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();

    await expect(fixture.supervisor.stop()).rejects.toThrow("Opensteer did not stop cleanly");
  });

  it("releases an agent-mode restart on timeout and keeps the old bridge fenced", async () => {
    const settled = deferred<boolean>();
    const fixture = supervisorFixture(null);
    fixture.computerUse.workerDisconnected.mockReturnValueOnce({
      settled: settled.promise,
      withinGrace: Promise.resolve(false),
    });
    await fixture.supervisor.start();
    await expect(fixture.supervisor.restartForAgentMode()).rejects.toThrow("Couldn't confirm");
    expect(fixture.supervisor.status).toMatchObject({
      state: "degraded",
      issue: { code: "shutdown-incomplete", component: "runner" },
    });
    expect(specsOf(fixture, "runner")).toHaveLength(1);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();
    settled.resolve(true);
    await fixture.supervisor.restartForAgentMode();
    expect(fixture.supervisor.status.state).toBe("ready");
    expect(specsOf(fixture, "host")).toHaveLength(1);
    expect(specsOf(fixture, "runner")).toHaveLength(2);
    await fixture.supervisor.stop();
  });

  it.each(["host", "postgresql"] as const)(
    "recovers %s if it exits after late cleanup makes the Runner retryable",
    async (component) => {
      const settled = deferred<boolean>();
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        restartBackoffMs: 1,
      });
      fixture.computerUse.workerDisconnected.mockReturnValueOnce({
        settled: settled.promise,
        withinGrace: Promise.resolve(false),
      });
      await fixture.supervisor.start();
      await expect(fixture.supervisor.restartForAgentMode()).rejects.toThrow("Couldn't confirm");
      settled.resolve(true);
      await vi.waitFor(() =>
        expect(fixture.supervisor.status.issue?.code).toBe("runner-unavailable"),
      );
      expect(childrenOf(fixture, "runner")).toHaveLength(1);

      childrenOf(fixture, component)[0]!.emit("exit", 1, null);
      await vi.waitFor(() => expect(fixture.supervisor.status.state).toBe("ready"));
      expect(childrenOf(fixture, "host")).toHaveLength(2);
      expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
      expect(childrenOf(fixture, "runner")).toHaveLength(2);
      await fixture.supervisor.stop();
    },
  );

  it("recovers the backend once if both services exit just after the cleanup deadline", async () => {
    const settled = deferred<boolean>();
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      restartBackoffMs: 1,
    });
    fixture.computerUse.workerDisconnected.mockReturnValueOnce({
      settled: settled.promise,
      withinGrace: Promise.resolve(false),
    });
    await fixture.supervisor.start();
    await expect(fixture.supervisor.restartForAgentMode()).rejects.toThrow("Couldn't confirm");
    childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
    childrenOf(fixture, "postgresql")[0]!.emit("exit", 1, null);
    await vi.waitFor(() => {
      expect(childrenOf(fixture, "host")).toHaveLength(2);
      expect(fixture.supervisor.status.issue?.code).toBe("shutdown-incomplete");
    });
    settled.resolve(false);
    await vi.waitFor(() =>
      expect(fixture.supervisor.status.issue?.detail).toContain("did not confirm cleanup"),
    );
    await expect(fixture.supervisor.start()).rejects.toThrow("did not confirm cleanup");
    expect(childrenOf(fixture, "host")).toHaveLength(2);
    expect(childrenOf(fixture, "postgresql")).toHaveLength(2);
    expect(childrenOf(fixture, "runner")).toHaveLength(1);
    await expect(fixture.supervisor.stop()).rejects.toThrow("did not stop cleanly");
  });

  it("lets shutdown overtake an agent-mode restart waiting for computer-use cleanup", async () => {
    const withinGrace = deferred<boolean>();
    const settled = deferred<boolean>();
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      computerUse: {
        workerDisconnected: () => ({
          settled: settled.promise,
          withinGrace: withinGrace.promise,
        }),
      },
    });
    await fixture.supervisor.start();

    const restarting = fixture.supervisor.restartForAgentMode();
    await vi.waitFor(() => expect(fixture.computerUse.workerDisconnected).toHaveBeenCalledOnce());
    const stopping = fixture.supervisor.stop();
    const stopped = expect(stopping).rejects.toThrow("Opensteer did not stop cleanly");
    withinGrace.resolve(false);
    await stopped;
    await expect(restarting).resolves.toBeUndefined();

    settled.resolve(true);
    await vi.waitFor(() => expect(fixture.supervisor.status.state).toBe("stopped"));
    expect(specsOf(fixture, "runner")).toHaveLength(1);
    expect(fixture.computerUse.startForSlot).toHaveBeenCalledOnce();
  });

  it("propagates the resolved login PATH to Runner and fails explicitly when it is unavailable", async () => {
    const fixture = supervisorFixture(null, {
      resolve: vi.fn(async () => ({ HOME: "/Users/test", PATH: "/opt/homebrew/bin:/usr/bin" })),
    });
    await fixture.supervisor.start();
    expect(
      fixture.processes.specs.findLast(({ component }) => component === "runner")?.environment.PATH,
    ).toBe("/opt/homebrew/bin:/usr/bin");
    await fixture.supervisor.stop();

    const unavailable = supervisorFixture(null, {
      resolve: vi.fn(async () => {
        const { PersonalUserEnvironmentError } = await import("./personal-user-environment.js");
        throw new PersonalUserEnvironmentError("The login shell provided no usable PATH.");
      }),
    });
    await expect(unavailable.supervisor.start()).rejects.toThrow(/no usable PATH/u);
    expect(unavailable.supervisor.status).toMatchObject({
      issue: { code: "provider-environment-unavailable", component: "runner" },
      state: "repair-required",
    });
    expect(unavailable.processes.specs.some(({ component }) => component === "runner")).toBe(false);
  });
});

function supervisorFixture(
  existing: PersonalDeploymentManifest | null,
  userEnvironment?: { resolve(): Promise<Readonly<Record<string, string>>> },
  releaseValue: VerifiedPersonalRuntimeRelease = verifiedRelease(),
  loopbackPorts: {
    assertAvailable(port: number, component: "host" | "postgresql"): Promise<void>;
  } = { assertAvailable: async () => undefined },
  restarts: {
    readonly syncExtensionDirectory?: (
      options: import("./browser-extension-directory.js").BrowserExtensionDirectoryOptions,
    ) => Promise<string | null>;
    readonly restartBackoffMs?: number;
    readonly databaseCheckMs?: number;
    readonly passkeys?: boolean;
    readonly dataReset?: PersonalDataReset;
    readonly files?: PersonalDeploymentFilesystemPort;
    readonly agentsStoppedSince?: () => string | null;
    readonly onContainedBoot?: (mode: string) => void;
    readonly onFinishingSignIn?: (ms: number) => void;
    readonly onUncontainedBoot?: (mode: string) => void;
    readonly readRunnerBootReceipt?: (file: string) => Promise<string>;
    /** Undefined takes the app's own limit; every other fixture ends its waits after half a second. */
    readonly startupTimeoutMs?: number | undefined;
    readonly inspectRunnerIdentity?: NonNullable<
      ConstructorParameters<typeof PersonalDeploymentSupervisor>[0]["inspectRunnerIdentity"]
    >;
    readonly stopProofPollMs?: number;
    readonly upgradePostgres?: NonNullable<
      ConstructorParameters<typeof PersonalDeploymentSupervisor>[0]["upgradePostgres"]
    >;
    readonly checkPluginAgentWorkStopped?: NonNullable<
      PersonalHostControlPort["checkPluginAgentWorkStopped"]
    >;
    readonly shelf?: PersonalHomeShelf;
    readonly moveHoldsHome?: () => Promise<boolean>;
    readonly onSuperseded?: (home: { deploymentId: string; hostInstanceId: string }) => void;
    readonly superseded?: NonNullable<PersonalHostControlPort["superseded"]>;
    readonly supersededPollMs?: number;
    readonly computerUse?: Partial<
      NonNullable<ConstructorParameters<typeof PersonalDeploymentSupervisor>[0]["computerUse"]>
    >;
    readonly appVersion?: string;
    readonly postgresPrivilege?: () => Promise<PostgresPrivilege>;
  } = {},
) {
  const lifecycle: string[] = [];
  const files = new MemoryPersonalFiles(existing);
  const processes = new MemoryProcesses(files, lifecycle);
  const release = vi.fn(async () => releaseValue);
  const verified = {
    bootstrapMethods: [],
    capabilities: [],
    discovery: {
      canonicalOrigin: `http://127.0.0.1:${existing?.hostPort ?? 4310}`,
      deploymentId: existing?.deploymentId ?? createId("deployment"),
      hostInstanceId: existing?.hostInstanceId ?? createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" as const },
      deploymentShape: {
        kind: "personal" as const,
      },
    },
    endpoint: {
      kind: "canonical" as const,
      origin: `http://127.0.0.1:${existing?.hostPort ?? 4310}`,
      verifiedAt: "2026-08-12T12:00:00.000Z",
    },
  };
  const host = {
    bootstrap: vi.fn(async () => {
      lifecycle.push("host.bootstrap");
      return { runnerEnrollmentToken: "runner-enrollment-token-12345" };
    }),
    claimOwner: vi.fn<PersonalHostControlPort["claimOwner"]>(async () => "ses_owner"),
    ensureAgentHome: vi.fn(async () => {
      lifecycle.push("host.ensureAgentHome");
    }),
    waitForHost: vi.fn<PersonalHostControlPort["waitForHost"]>(async () => {
      const discovery = {
        ...verified.discovery,
        deploymentId: files.manifest?.deploymentId ?? verified.discovery.deploymentId,
        hostInstanceId: files.manifest?.hostInstanceId ?? verified.discovery.hostInstanceId,
      };
      return { ...verified, discovery, discoveryEnvelope: testDiscoveryEnvelope(discovery) };
    }),
    waitForBrowserPlacement: vi.fn<PersonalHostControlPort["waitForBrowserPlacement"]>(
      async () => undefined,
    ),
    waitForMessaging: vi.fn<PersonalHostControlPort["waitForMessaging"]>(async () => {
      lifecycle.push("messaging.attached");
    }),
    hasExternalMessagingConnections: vi.fn<
      NonNullable<PersonalHostControlPort["hasExternalMessagingConnections"]>
    >(async () => true),
    waitForRunner: vi.fn<PersonalHostControlPort["waitForRunner"]>(async () => {
      lifecycle.push("host.waitForRunner");
    }),
    ...(restarts.checkPluginAgentWorkStopped
      ? { checkPluginAgentWorkStopped: restarts.checkPluginAgentWorkStopped }
      : {}),
    ...(restarts.superseded ? { superseded: restarts.superseded } : {}),
  } satisfies PersonalHostControlPort;
  const browsers: TestLocalBrowserHandle[] = [];
  const localRuntimes = {
    startBrowser: vi.fn(async (input: { readonly runtimeId: string }) => {
      const browser = new TestLocalBrowserHandle(lifecycle, input.runtimeId);
      browsers.push(browser);
      return browser;
    }),
  } satisfies PersonalLocalRuntimePort;
  const computerUse = {
    startForSlot: vi.fn(
      restarts.computerUse?.startForSlot ??
        (async () => ({
          token: "c".repeat(43),
          url: new URL("ws://127.0.0.1:7788/v1/computer-use"),
        })),
    ),
    stopForSlot: vi.fn(restarts.computerUse?.stopForSlot ?? (async () => undefined)),
    workerDisconnected: vi.fn(
      restarts.computerUse?.workerDisconnected ??
        (() => ({
          settled: Promise.resolve(true),
          withinGrace: Promise.resolve(true),
        })),
    ),
  };
  const catalog = {
    entries: [] as DeploymentConnection[],
    revision: 7,
    load: vi.fn(
      async () => ({ deployments: catalog.entries, revision: catalog.revision }) as never,
    ),
    remove: vi.fn(async (deploymentId: string, revision?: number) => {
      if (revision === catalog.revision)
        catalog.entries = catalog.entries.filter(
          ({ authority }) => authority.document.deploymentId !== deploymentId,
        );
      return {} as never;
    }),
    upsertAndSelect: vi.fn(async (connection: DeploymentConnection) => {
      catalog.entries = [connection];
      return {} as never;
    }),
  };
  let currentCredentialKey = "k".repeat(43);
  const credentials = {
    ensure: vi.fn(async (): Promise<PersonalDeploymentSecrets> => ({
      credentialKey: currentCredentialKey,
      databasePassword: "d".repeat(64),
      hostAuthSecret: "h".repeat(64),
      hostKeyFingerprint: `sha256:${"a".repeat(43)}`,
      messagingEnrollmentToken: "m".repeat(64),
    })),
    adoptCredentialKey: vi.fn(async (_manifest, _paths, key: string) => {
      currentCredentialKey = key;
    }),
  };
  let nextPort = 4310;
  const logs: Record<string, unknown>[] = [];
  const supervisor = new PersonalDeploymentSupervisor({
    ...(restarts.syncExtensionDirectory
      ? { userDataDirectory: "/test", syncExtensionDirectory: restarts.syncExtensionDirectory }
      : {}),
    ...(restarts.dataReset ? { dataReset: restarts.dataReset } : {}),
    ...(restarts.agentsStoppedSince ? { agentsStoppedSince: restarts.agentsStoppedSince } : {}),
    ...(restarts.onContainedBoot ? { onContainedBoot: restarts.onContainedBoot } : {}),
    ...(restarts.onUncontainedBoot ? { onUncontainedBoot: restarts.onUncontainedBoot } : {}),
    ...(restarts.readRunnerBootReceipt
      ? { readRunnerBootReceipt: restarts.readRunnerBootReceipt }
      : {}),
    ...(restarts.stopProofPollMs !== undefined
      ? { stopProofPollMs: restarts.stopProofPollMs }
      : {}),
    ...(restarts.appVersion ? { appVersion: restarts.appVersion } : {}),
    passkeys: restarts.passkeys === true,
    // Never the account running the tests: a CI job may run as root.
    postgresPrivilege: restarts.postgresPrivilege ?? (async () => "unprivileged"),
    allocatePort: async () => nextPort++,
    log: (event, fields) => logs.push({ event, ...fields }),
    baseEnvironment: { HOME: "/Users/test", PATH: "/usr/bin" },
    catalog,
    computerName: async () => "Studio Mac",
    computerUse,
    credentials,
    files: restarts.files ?? files,
    host,
    // A Deployment that already exists has a Runner that enrolled on an earlier launch.
    inspectRunnerIdentity:
      restarts.inspectRunnerIdentity ??
      (async () =>
        existing
          ? { enrolled: true, environmentId: existing.environmentId, runnerId: existing.runnerId }
          : null),
    localRuntimes,
    loopbackPorts,
    processes,
    release,
    releaseDirectory: "/Applications/Opensteer.app/Contents/Resources/personal-runtime",
    restartBackoffMs: restarts.restartBackoffMs ?? 1,
    shutdownTimeoutMs: 500,
    ...(restarts.onFinishingSignIn ? { onFinishingSignIn: restarts.onFinishingSignIn } : {}),
    ...("startupTimeoutMs" in restarts
      ? restarts.startupTimeoutMs === undefined
        ? {}
        : { startupTimeoutMs: restarts.startupTimeoutMs }
      : { startupTimeoutMs: 500 }),
    ...(restarts.upgradePostgres ? { upgradePostgres: restarts.upgradePostgres } : {}),
    ...(userEnvironment ? { userEnvironment } : {}),
    ...(restarts.shelf ? { shelf: restarts.shelf } : {}),
    ...(restarts.moveHoldsHome ? { moveHoldsHome: restarts.moveHoldsHome } : {}),
    ...(restarts.onSuperseded ? { onSuperseded: restarts.onSuperseded } : {}),
    supersededPollMs: restarts.supersededPollMs ?? 5,
    ...(restarts.databaseCheckMs ? { databaseCheckMs: restarts.databaseCheckMs } : {}),
  });
  return {
    browsers,
    catalog,
    computerUse,
    credentials,
    files,
    host,
    lifecycle,
    localRuntimes,
    logs,
    processes,
    release,
    releaseValue,
    supervisor,
  };
}

type SupervisorFixture = ReturnType<typeof supervisorFixture>;

function childrenOf(fixture: SupervisorFixture, component: PersonalProcessSpec["component"]) {
  return fixture.processes.children.filter((child) => child.component === component);
}

/** Every environment name that would change what a Home service trusts. */
const untrustedTrustInputs = {
  NODE_EXTRA_CA_CERTS: "/tmp/inspection-root.pem",
  NODE_OPTIONS: "--use-openssl-ca",
  NODE_USE_SYSTEM_CA: "0",
  OPENSSL_CONF: "/tmp/openssl.cnf",
  SSL_CERT_DIR: "/tmp/certs",
  SSL_CERT_FILE: "/tmp/cert.pem",
} as const;

function specsOf(fixture: SupervisorFixture, component: "host" | "runner" | "messaging") {
  return fixture.processes.specs.filter((spec) => spec.component === component);
}

function observeStatus(
  supervisor: PersonalDeploymentSupervisor,
): DesktopPersonalDeploymentStatus[] {
  const observed: DesktopPersonalDeploymentStatus[] = [];
  supervisor.subscribe((status) => observed.push(status));
  return observed;
}

/** Recovered means degraded first, then every component ready again. */
async function waitForRecovery(
  fixture: SupervisorFixture,
  observed: readonly DesktopPersonalDeploymentStatus[],
  timeout = 1_000,
): Promise<void> {
  await vi.waitFor(
    () => {
      expect(observed.some(({ state }) => state === "degraded")).toBe(true);
      expect(fixture.supervisor.status).toMatchObject({
        components: {
          browser: { state: "ready" },
          host: { state: "ready" },
          messaging: { state: "ready" },
          postgresql: { state: "ready" },
          runner: { state: "ready" },
        },
        state: "ready",
      });
    },
    { interval: 5, timeout },
  );
}

class MemoryPersonalFiles implements PersonalDeploymentFilesystemPort {
  databasePresent: boolean;
  failNextSave = false;
  manifest: PersonalDeploymentManifest | null;
  readonly create = vi.fn(async (input: Omit<PersonalDeploymentManifest, "revision">) => {
    this.manifest ??= { ...input, revision: 0 };
    return this.manifest;
  });
  readonly paths: PersonalDeploymentPreparedPaths = {
    browserProfileRoot: "/data/browser-profiles",
    browserProfilesDirectory: "/data/browser-profiles",
    credentialKeyPath: "/data/host/credentials.key",
    hostDataDirectory: "/data/host",
    hostPrivateKeyPath: "/data/host/private.pem",
    hostPublicKeyPath: "/data/host/public.pem",
    logsDirectory: "/data/logs",
    manifestPath: "/data/deployment.json",
    messagingDataDirectory: "/data/channel-runtime",
    postgresDataDirectory: "/data/postgres",
    postgresLogPath: "/data/logs/postgres.log",
    rootDirectory: "/data",
    runnerDataDirectory: "/data/runner",
    runtimeDirectory: "/data/runtime",
    temporaryDirectory: "/data/tmp",
  };

  constructor(manifest: PersonalDeploymentManifest | null) {
    this.manifest = manifest;
    this.databasePresent = manifest?.databaseInitialized ?? false;
  }

  async commitCompatibleRelease(
    previous: PersonalDeploymentManifest,
    release: PersonalDeploymentManifest["release"],
    updatedAt: string,
  ): Promise<PersonalDeploymentManifest> {
    for (const [before, after] of [
      [previous.release.hostVersion, release.hostVersion],
      [previous.release.postgresVersion, release.postgresVersion],
      [previous.release.runnerVersion, release.runnerVersion],
    ] as const) {
      if (numericVersion(after) < numericVersion(before)) {
        throw new PersonalRuntimeTransitionError("Personal runtime updates cannot move backward.");
      }
    }
    return this.save(previous, {
      ...previous,
      release,
      revision: previous.revision + 1,
      updatedAt,
    });
  }

  async load(): Promise<PersonalDeploymentManifest | null> {
    return this.manifest;
  }

  async inspectManifest(): Promise<PersonalDeploymentManifestRead> {
    return this.manifest === null
      ? ({ kind: "absent" } as const)
      : ({ kind: "present", manifest: this.manifest } as const);
  }

  async inspectDatabase(): Promise<"empty" | "initialized" | "inconsistent"> {
    return this.databasePresent ? "initialized" : "empty";
  }

  /** The version the pinned pre-conversion copy came from, once one exists. */
  pinnedFrom: string | null = null;
  readonly snapshotDatabase = vi.fn(
    async (
      manifest: PersonalDeploymentManifest,
      _toRelease: PersonalRuntimeIdentity,
      _createdAt: Date,
      pinned?: boolean,
    ) => {
      if (pinned) this.pinnedFrom = manifest.release.hostVersion;
      return "20261028T120000Z-1.2.3";
    },
  );
  /** Existing fixtures predate the gate; the conversion tests turn it off. */
  converted = true;
  readonly personalStateConverted = vi.fn(async () => this.converted);
  readonly markPersonalStateConverted = vi.fn(async () => {
    this.converted = true;
  });
  readonly pinnedSnapshotSourceVersion = vi.fn(async (): Promise<string | null> => this.pinnedFrom);

  readonly stageDatabaseInitPassword = vi.fn(
    async (_: PersonalDeploymentManifest, password: string) => {
      this.stagedDatabasePassword = password;
      return "/data/tmp/initdb-password";
    },
  );

  readonly discardDatabaseInitPassword = vi.fn(async () => {
    this.stagedDatabasePassword = null;
  });

  stagedDatabasePassword: string | null = null;

  async prepare(): Promise<PersonalDeploymentPreparedPaths> {
    return this.paths;
  }

  async save(
    previous: PersonalDeploymentManifest,
    next: PersonalDeploymentManifest,
  ): Promise<PersonalDeploymentManifest> {
    if (this.manifest?.revision !== previous.revision) throw new Error("concurrent manifest");
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error("simulated manifest interruption");
    }
    this.manifest = next;
    return next;
  }
}

function numericVersion(value: string): number {
  const [major = 0, minor = 0, patch = 0] = value.split(".").map(Number);
  return major * 1_000_000 + minor * 1_000 + patch;
}

class MemoryProcesses implements PersonalProcessPort {
  readonly children: MemoryChild[] = [];
  readonly kills: string[] = [];
  readonly specs: PersonalProcessSpec[] = [];
  readonly refuseToSpawn = new Set<PersonalProcessSpec["component"]>();
  readonly #files: MemoryPersonalFiles;
  readonly #lifecycle: string[];

  constructor(files: MemoryPersonalFiles, lifecycle: string[]) {
    this.#files = files;
    this.#lifecycle = lifecycle;
  }

  async run(
    spec: PersonalProcessSpec,
    _options?: PersonalOneShotProcessOptions,
  ): Promise<PersonalProcessResult> {
    this.specs.push(spec);
    if (spec.executable.endsWith("initdb")) {
      this.#files.databasePresent = true;
    }
    return { code: 0, signal: null, stderr: "", stdout: "" };
  }

  spawn(spec: PersonalProcessSpec): PersonalChildProcess {
    this.specs.push(spec);
    if (this.refuseToSpawn.has(spec.component)) {
      throw new Error(`${spec.component} executable is missing from this release`);
    }
    this.#lifecycle.push(`${spec.component}.spawn`);
    const child = new MemoryChild(spec.component, this.kills, this.#lifecycle);
    this.children.push(child);
    return child;
  }
}

class MemoryChild extends EventEmitter implements PersonalChildProcess {
  readonly stderr = new PassThrough();
  readonly stdout = new PassThrough();
  readonly component: PersonalProcessSpec["component"];
  ignoresGracefulStop = false;
  readonly #kills: string[];
  readonly #lifecycle: string[];

  constructor(component: PersonalProcessSpec["component"], kills: string[], lifecycle: string[]) {
    super();
    this.component = component;
    this.#kills = kills;
    this.#lifecycle = lifecycle;
  }

  async terminate(mode: "force" | "graceful"): Promise<void> {
    const signal = mode === "graceful" ? "SIGTERM" : "SIGKILL";
    this.#kills.push(`${this.component}:${signal}`);
    this.#lifecycle.push(`${this.component}.stop`);
    if (mode === "graceful" && this.ignoresGracefulStop) return;
    this.stderr.end();
    this.stdout.end();
    queueMicrotask(() => this.emit("exit", 0, signal));
  }
}

class TestLocalBrowserHandle implements PersonalLocalBrowserHandle {
  readonly bridgeToken = "bridge-token";
  readonly runtimeId: string;
  readonly signIn = true;
  readonly personFill = true;
  readonly url = new URL("http://127.0.0.1:4399");
  readonly #lifecycle: string[];
  readonly stop = vi.fn(async () => {
    this.#lifecycle.push("browser.stop");
  });

  constructor(lifecycle: string[], runtimeId: string) {
    this.#lifecycle = lifecycle;
    this.#lifecycle.push("browser.start");
    this.runtimeId = runtimeId;
  }
}

function deploymentManifest(
  overrides: Partial<PersonalDeploymentManifest> = {},
): PersonalDeploymentManifest {
  return {
    createdAt: "2026-08-12T12:00:00.000Z",
    databaseInitialized: false,
    deploymentId: createId("deployment"),
    environmentId: createId("environment"),
    hostInstanceId: createId("hostInstance"),
    hostKeyFingerprint: `sha256:${"a".repeat(43)}`,
    hostPort: 4310,
    name: "This computer",
    ownerInitialized: false,
    postgresPort: 4311,
    release: verifiedRelease().identity,
    revision: 0,
    runnerId: createId("runner") as RunnerId,
    schemaVersion: 3,
    setupIntentId: "019ff6c2-309a-7380-9093-e126eb2bda4b",
    updatedAt: "2026-08-12T12:00:00.000Z",
    ...overrides,
  };
}

function verifiedRelease(
  overrides: Partial<
    Pick<
      VerifiedPersonalRuntimeRelease["identity"],
      "hostVersion" | "postgresMajor" | "postgresVersion" | "runnerVersion"
    >
  > & {
    readonly legacyPostgres?: VerifiedPersonalRuntimeRelease["legacyPostgres"];
  } = {},
): VerifiedPersonalRuntimeRelease {
  const { legacyPostgres = null, ...identityOverrides } = overrides;
  const entrypoints = {
    browserHarness: "/release/browser-harness",
    channelRuntime: "/release/channel-runtime",
    host: "/release/host",
    initdb: "/release/initdb",
    nativeFsHelper: "/release/native-fs",
    node: "/release/node",
    pgDump: "/release/pg-dump",
    pgIsReady: "/release/pg-isready",
    pgRestore: "/release/pg-restore",
    postgres: "/release/postgres",
    psql: "/release/psql",
    runner: "/release/runner",
  };
  const identity = {
    architecture: "arm64" as const,
    hostVersion: "1.2.3",
    manifestSha256: "a".repeat(64),
    operatingSystem: "darwin" as const,
    postgresMajor: 17,
    postgresVersion: "17.4.0",
    runnerVersion: "2.3.4",
    ...identityOverrides,
  };
  identity.manifestSha256 =
    JSON.stringify(identityOverrides) === "{}" ? "a".repeat(64) : "b".repeat(64);
  return {
    assets: {
      agentSkills: "/release/agent-skills",
      webDistribution: {
        directory: "/release/web",
        hostVersion: "1.2.3",
        manifestPath: "/release/web/opensteer-web.json",
      },
    },
    directory: "/release",
    entrypoints,
    harnesses: {
      codex: "/release/codex/bin/codex",
      opencode: "/release/bin/opencode",
      pi: "/release/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    },
    identity,
    legacyPostgres,
    manifest: {
      architecture: "arm64",
      assets: {
        agentSkills: "agent-skills",
        webDistribution: {
          directory: "web",
          hostVersion: "1.2.3",
          manifest: "web/opensteer-web.json",
        },
      },
      entrypoints: {
        browserHarness: "browser-harness",
        channelRuntime: "channel-runtime",
        host: "host",
        initdb: "initdb",
        nativeFsHelper: "native-fs",
        node: "node",
        pgDump: "pg-dump",
        pgIsReady: "pg-isready",
        pgRestore: "pg-restore",
        postgres: "postgres",
        psql: "psql",
        runner: "runner",
      },
      files: [
        ...Object.keys(entrypoints).map((name) => ({
          mode: "executable" as const,
          path:
            name === "browserHarness"
              ? "browser-harness"
              : name === "channelRuntime"
                ? "channel-runtime"
                : name === "pgDump"
                  ? "pg-dump"
                  : name === "pgIsReady"
                    ? "pg-isready"
                    : name === "pgRestore"
                      ? "pg-restore"
                      : name === "nativeFsHelper"
                        ? "native-fs"
                        : name,
          sha256: "a".repeat(64),
        })),
        { mode: "executable" as const, path: "codex/bin/codex", sha256: "a".repeat(64) },
        { mode: "executable" as const, path: "bin/opencode", sha256: "a".repeat(64) },
        {
          mode: "code" as const,
          path: "pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
          sha256: "a".repeat(64),
        },
        { mode: "data" as const, path: "agent-skills/plugin.json", sha256: "a".repeat(64) },
        {
          mode: "data" as const,
          path: "agent-skills/skills/test/SKILL.md",
          sha256: "a".repeat(64),
        },
        { mode: "data" as const, path: "web/index.html", sha256: "a".repeat(64) },
        {
          mode: "data" as const,
          path: "web/opensteer-web.json",
          sha256: "a".repeat(64),
        },
      ],
      harnesses: {
        codex: "codex/bin/codex",
        opencode: "bin/opencode",
        pi: "pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      },
      hostVersion: "1.2.3",
      operatingSystem: "darwin",
      postgresMajor: 17,
      postgresVersion: "17.4.0",
      runnerVersion: "2.3.4",
      schemaVersion: 8,
      ...identityOverrides,
    },
  };
}

/** A file-system error as Node raises it. */
function diskError(code: "EIO" | "EMFILE" | "ENOSPC"): NodeJS.ErrnoException {
  const text = {
    EIO: "i/o error",
    EMFILE: "too many open files",
    ENOSPC: "no space left on device",
  }[code];
  const filePath = "/Users/test/Library/Application Support/Opensteer/personal";
  return Object.assign(new Error(`${code}: ${text}, open '${filePath}'`), {
    code,
    path: filePath,
    syscall: "open",
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

it.each([false, true])(
  "starts the Personal Host with its configured passkey flag (%s)",
  async (passkeys) => {
    const fixture = supervisorFixture(
      null,
      undefined,
      verifiedRelease(),
      { assertAvailable: async () => undefined },
      { passkeys },
    );
    try {
      await fixture.supervisor.start();
      expect(
        fixture.processes.specs.find(({ component }) => component === "host")?.environment
          .OPENSTEER_PASSKEYS,
      ).toBe(passkeys ? "1" : "0");
    } finally {
      await fixture.supervisor.stop();
    }
  },
);

it("keeps looking for Home Stop proof across transient faults and Home restarts, ends when Home changes or is removed, and fails on permanent refusal", async () => {
  const stoppedSince = "2026-11-22T09:00:00.000Z";
  const seenOrigins: string[] = [];
  let checks = 0;
  let mode: "slow-then-restart" | "refuse" | "remove" | "replace" = "slow-then-restart";

  let fixture!: ReturnType<typeof supervisorFixture>;
  fixture = supervisorFixture(
    null,
    undefined,
    verifiedRelease(),
    { assertAvailable: async () => undefined },
    {
      restartBackoffMs: 5,
      stopProofPollMs: 5,
      checkPluginAgentWorkStopped: vi.fn(async (origin, _dep, _env, _runner, since) => {
        expect(since).toBe(stoppedSince);
        seenOrigins.push(origin);
        checks += 1;
        if (mode === "refuse") {
          throw new PersonalHostBootstrapRefusedError("unauthorized", "Sign in required");
        }
        if (mode === "slow-then-restart") {
          if (checks === 1) throw new Error("transient fault while Home restarts");
          // Wait until the crashed Host has restarted and reported ready again.
          return (
            childrenOf(fixture, "host").length >= 2 && fixture.supervisor.status.state === "ready"
          );
        }
        return false;
      }),
    },
  );

  try {
    // 1. Before any hosted Home exists: resolves true (nothing more to prove).
    await expect(
      fixture.supervisor.waitForStopProof(stoppedSince, new AbortController().signal),
    ).resolves.toBe(true);

    // 2. Start Home, begin looking for proof, restart Home mid-look, confirm once restarted.
    await fixture.supervisor.start();
    const looking = fixture.supervisor.waitForStopProof(stoppedSince, new AbortController().signal);
    await vi.waitFor(() => expect(checks).toBeGreaterThanOrEqual(2));
    // Crash the Host process so the supervisor restarts it mid-look.
    childrenOf(fixture, "host")[0]!.emit("exit", 1, null);
    await expect(looking).resolves.toBe(true);
    expect(childrenOf(fixture, "host").length).toBeGreaterThanOrEqual(2);
    expect(seenOrigins.length).toBeGreaterThanOrEqual(3);

    // 3. Permanent Home refusal rethrows PersonalHostBootstrapRefusedError.
    mode = "refuse";
    await expect(
      fixture.supervisor.waitForStopProof(stoppedSince, new AbortController().signal),
    ).rejects.toBeInstanceOf(PersonalHostBootstrapRefusedError);

    // 4. Replaced Home: proof stays pending until full recovery installs the
    // matching signed runtime, then follows that Home and asks it independently.
    mode = "replace";
    const originalInspect = fixture.files.inspectManifest.bind(fixture.files);
    const current = fixture.files.manifest!;
    const replacement: PersonalDeploymentManifest = {
      ...current,
      deploymentId: createId("deployment"),
      environmentId: createId("environment"),
      hostInstanceId: createId("hostInstance"),
      revision: current.revision + 1,
      runnerId: createId("runner"),
      setupIntentId: crypto.randomUUID(),
      updatedAt: new Date(Date.parse(current.updatedAt) + 1_000).toISOString(),
    };
    const askedDeployments: string[] = [];
    vi.mocked(fixture.host.checkPluginAgentWorkStopped!).mockImplementation(
      async (_origin, depId) => {
        askedDeployments.push(depId);
        return depId === replacement.deploymentId;
      },
    );
    const replacementProof = fixture.supervisor.waitForStopProof(
      stoppedSince,
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(askedDeployments).toContain(current.deploymentId));
    fixture.files.manifest = replacement;
    childrenOf(fixture, "runner").at(-1)!.emit("exit", 1, null);
    await expect(replacementProof).resolves.toBe(true);
    expect(askedDeployments).toContain(replacement.deploymentId);
    expect(fixture.supervisor.status.state).toBe("ready");

    // 5. Removed Home (manifest becomes null mid-look): nothing left to prove, resolves true.
    mode = "remove";
    let removeCount = 0;
    const removeSpy = vi.spyOn(fixture.files, "inspectManifest").mockImplementation(async () => {
      removeCount += 1;
      return removeCount >= 2 ? { kind: "absent" } : originalInspect();
    });
    vi.mocked(fixture.host.checkPluginAgentWorkStopped!).mockResolvedValue(false);
    await expect(
      fixture.supervisor.waitForStopProof(stoppedSince, new AbortController().signal),
    ).resolves.toBe(true);
    removeSpy.mockRestore();
  } finally {
    await fixture.supervisor.stop();
  }
});

it("keeps Home Stop proof pending across a transient manifest read failure", async () => {
  const stoppedSince = "2026-12-12T02:45:00.000Z";
  let checks = 0;
  const fixture = supervisorFixture(
    deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
    undefined,
    undefined,
    undefined,
    {
      checkPluginAgentWorkStopped: vi.fn(async () => {
        checks += 1;
        return checks >= 2;
      }),
      stopProofPollMs: 5,
    },
  );
  await fixture.supervisor.start();
  const originalInspect = fixture.files.inspectManifest.bind(fixture.files);
  let inspections = 0;
  vi.spyOn(fixture.files, "inspectManifest").mockImplementation(async () => {
    inspections += 1;
    if (inspections === 2)
      throw Object.assign(new Error("temporary manifest read failure"), { code: "EIO" });
    return originalInspect();
  });

  try {
    await expect(
      fixture.supervisor.waitForStopProof(stoppedSince, new AbortController().signal),
    ).resolves.toBe(true);
    expect(checks).toBe(2);
    expect(inspections).toBeGreaterThanOrEqual(3);
  } finally {
    await fixture.supervisor.stop();
  }
});

it("keeps Home Stop proof pending while the production manifest is invalid", async () => {
  const stoppedSince = "2026-12-12T03:10:00.000Z";
  const root = await mkdtemp(path.join(tmpdir(), "opensteer-invalid-stop-proof-"));
  const dataDirectory = path.join(root, "data");
  await mkdir(dataDirectory);
  const nativeFiles = new NativePersonalDeploymentFilesystem({
    dataDirectory,
    minimumFreeBytes: 0,
  });
  await writeFile(nativeFiles.manifestPath, "not-json\n", "utf8");
  const manifest = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
  let checks = 0;
  const fixture = supervisorFixture(manifest, undefined, undefined, undefined, {
    checkPluginAgentWorkStopped: vi.fn(async () => {
      checks += 1;
      return checks >= 2;
    }),
    stopProofPollMs: 5,
  });

  try {
    await fixture.supervisor.start();
    const inspect = vi
      .spyOn(fixture.files, "inspectManifest")
      .mockImplementation(() => nativeFiles.inspectManifest());
    const proof = fixture.supervisor.waitForStopProof(stoppedSince, new AbortController().signal);
    await vi.waitFor(() => expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(checks).toBe(0);

    await writeFile(nativeFiles.manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
    await expect(proof).resolves.toBe(true);
    expect(checks).toBe(2);
  } finally {
    await fixture.supervisor.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

it("revalidates the exact Home after an in-flight positive Stop proof", async () => {
  const stoppedSince = "2026-12-12T03:25:00.000Z";
  const original = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
  const replacement: PersonalDeploymentManifest = {
    ...original,
    hostInstanceId: createId("hostInstance"),
    revision: original.revision + 1,
    updatedAt: new Date(Date.parse(original.updatedAt) + 1_000).toISOString(),
  };
  const originalProof = deferred<boolean>();
  const check = vi
    .fn<NonNullable<PersonalHostControlPort["checkPluginAgentWorkStopped"]>>()
    .mockImplementationOnce(async () => originalProof.promise)
    .mockResolvedValue(true);
  const fixture = supervisorFixture(original, undefined, undefined, undefined, {
    checkPluginAgentWorkStopped: check,
    stopProofPollMs: 5,
  });
  let state: PersonalDeploymentManifestRead = { kind: "present", manifest: original };
  const cancellation = new AbortController();

  try {
    await fixture.supervisor.start();
    const inspect = vi
      .spyOn(fixture.files, "inspectManifest")
      .mockImplementation(async () => state);
    const proof = fixture.supervisor.waitForStopProof(stoppedSince, cancellation.signal);
    let settled = false;
    void proof.finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());

    // B deliberately retains deployment/environment/Runner identity and the
    // same port. Only its signed Host instance and manifest revision change.
    state = { kind: "present", manifest: replacement };
    originalProof.resolve(true);
    await vi.waitFor(() => expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(check).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    cancellation.abort(new Error("Replacement runtime not installed."));
    await expect(proof).resolves.toBe(false);
  } finally {
    await fixture.supervisor.stop().catch(() => undefined);
  }

  const replacementCheck = vi.fn(async () => true);
  const replacementFixture = supervisorFixture(replacement, undefined, undefined, undefined, {
    checkPluginAgentWorkStopped: replacementCheck,
    stopProofPollMs: 5,
  });
  try {
    await replacementFixture.supervisor.start();
    await expect(
      replacementFixture.supervisor.waitForStopProof(stoppedSince, new AbortController().signal),
    ).resolves.toBe(true);
    expect(replacementCheck).toHaveBeenCalledOnce();
  } finally {
    await replacementFixture.supervisor.stop().catch(() => undefined);
  }
});

it("rejects an in-flight positive Home proof after cancellation", async () => {
  const stoppedSince = "2026-12-12T03:30:00.000Z";
  const response = deferred<boolean>();
  const check = vi.fn(async () => response.promise);
  const fixture = supervisorFixture(
    deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
    undefined,
    undefined,
    undefined,
    { checkPluginAgentWorkStopped: check, stopProofPollMs: 5 },
  );

  try {
    await fixture.supervisor.start();
    const cancellation = new AbortController();
    const proof = fixture.supervisor.waitForStopProof(stoppedSince, cancellation.signal);
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    cancellation.abort(new Error("Stop mode changed."));
    response.resolve(true);
    await expect(proof).resolves.toBe(false);
  } finally {
    await fixture.supervisor.stop().catch(() => undefined);
  }
});

it("does not confirm an existing Home when its Stop-proof capability is unavailable", async () => {
  const fixture = supervisorFixture(
    deploymentManifest({ databaseInitialized: true, ownerInitialized: true }),
  );
  try {
    await fixture.supervisor.start();
    await expect(
      fixture.supervisor.waitForStopProof("2026-12-12T03:35:00.000Z", new AbortController().signal),
    ).rejects.toThrow("Couldn't confirm that one task on this computer stopped.");
  } finally {
    await fixture.supervisor.stop().catch(() => undefined);
  }
});

it("paces waitForStopProof from 250 ms doubling up to a 5 s cap", async () => {
  const stoppedSince = "2026-11-22T09:00:00.000Z";
  let checks = 0;
  const fixture = supervisorFixture(
    null,
    undefined,
    verifiedRelease(),
    { assertAvailable: async () => undefined },
    {
      checkPluginAgentWorkStopped: vi.fn(async () => {
        checks += 1;
        return checks >= 8;
      }),
    },
  );

  await fixture.supervisor.start();
  try {
    vi.useFakeTimers();
    const pending = fixture.supervisor.waitForStopProof(stoppedSince, new AbortController().signal);

    // Poll 1 fires immediately.
    await vi.advanceTimersByTimeAsync(0);
    expect(checks).toBe(1);

    // Subsequent delays: 250, 500, 1000, 2000, 4000, 5000, 5000.
    for (const [expectedStep, delayMs] of [
      [2, 250],
      [3, 500],
      [4, 1_000],
      [5, 2_000],
      [6, 4_000],
      [7, 5_000],
      [8, 5_000],
    ] as const) {
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(checks).toBe(expectedStep - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(checks).toBe(expectedStep);
    }

    await expect(pending).resolves.toBe(true);
  } finally {
    vi.useRealTimers();
    await fixture.supervisor.stop();
  }
});

it("reports positive and negative boot containment outcomes under a saved Stop", async () => {
  const stoppedSince = "2026-11-22T09:00:00.000Z";
  for (const contained of [true, false]) {
    const onContainedBoot = vi.fn();
    const onUncontainedBoot = vi.fn();
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-boot-contain-"));
    const fixture = supervisorFixture(
      null,
      undefined,
      verifiedRelease(),
      { assertAvailable: async () => undefined },
      {
        agentsStoppedSince: () => stoppedSince,
        onContainedBoot,
        onUncontainedBoot,
      },
    );
    Object.assign(fixture.files.paths, { runnerDataDirectory: dir });
    const originalSpawn = fixture.processes.spawn.bind(fixture.processes);
    vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
      const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT;
      if (spec.component === "runner" && receipt) {
        const readyPayload = JSON.stringify({
          port: 43210,
          token: crypto.randomUUID(),
          earlierBootsContained: contained,
        });
        void mkdir(path.dirname(receipt), { recursive: true }).then(() =>
          writeFile(receipt, readyPayload, "utf8"),
        );
      }
      return originalSpawn(spec);
    });
    try {
      const starting = fixture.supervisor.start();
      if (contained) {
        await expect(starting).resolves.toMatchObject({ state: "ready" });
        await vi.waitFor(() =>
          expect(onContainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince),
        );
        expect(onUncontainedBoot).not.toHaveBeenCalled();
      } else {
        await expect(starting).rejects.toThrow(
          "Couldn't confirm that one task on this computer stopped.",
        );
        await vi.waitFor(() =>
          expect(onUncontainedBoot).toHaveBeenCalledExactlyOnceWith(stoppedSince),
        );
        expect(onContainedBoot).not.toHaveBeenCalled();
        expect(fixture.supervisor.status.state).toBe("degraded");
      }
    } finally {
      await fixture.supervisor.stop().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
});

it("returns false when shutting down while looking for Stop proof so DesktopLocalStop never logs confirmation without proof", async () => {
  const stoppedSince = "2026-11-22T09:00:00.000Z";
  const firstCheck = Promise.withResolvers<void>();
  const releaseCheck = Promise.withResolvers<boolean>();
  const fixture = supervisorFixture(
    null,
    undefined,
    verifiedRelease(),
    { assertAvailable: async () => undefined },
    {
      stopProofPollMs: 5,
      checkPluginAgentWorkStopped: vi.fn(async () => {
        firstCheck.resolve();
        return releaseCheck.promise;
      }),
    },
  );
  const log = vi.fn();
  const { DesktopLocalStop } = await import("../app/local-stop.js");
  const localStop = new DesktopLocalStop({
    store: { load: async () => ({ stopped: false, at: null }), save: async () => {} },
    restart: async () => {},
    confirm: (since, signal) => fixture.supervisor.waitForStopProof(since, signal),
    log,
    now: () => new Date(stoppedSince),
  });

  await fixture.supervisor.start();
  try {
    await localStop.restore();
    await localStop.stop();
    await firstCheck.promise;
    expect(localStop.confirming).toBe(true);

    // Supervisor begins shutting down BEFORE localStop.dispose() aborts its controller.
    fixture.supervisor.quiesce();
    releaseCheck.resolve(false);

    await vi.waitFor(() => expect(localStop.confirming).toBe(false));
    expect(localStop.stoppedAt).toBeNull();
    expect(log).not.toHaveBeenCalledWith("desktop.local-stop.home-confirmed", expect.anything());
  } finally {
    localStop.dispose();
    await fixture.supervisor.stop();
  }
});

describe("this Mac's own Opensteer moving", () => {
  function fakeShelf(current: { deploymentId: string; hostInstanceId: string } | null = null) {
    return {
      current: vi.fn(async () => current),
      clearForAdoption: vi.fn(async () => undefined),
      parkAdopted: vi.fn(async () => undefined),
      setAsideMoved: vi.fn(async () => undefined),
    };
  }

  it("adopts an archive into a new Home made with the move's Host instance and this Mac's device Runner, without starting its Host", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "adopt-"));
    try {
      const shelf = fakeShelf();
      const fixture = supervisorFixture(null, undefined, undefined, undefined, {
        shelf: shelf as never,
      });
      const device = path.join(directory, "device-runner");
      await mkdir(device, { recursive: true });
      await writeFile(path.join(device, "identity.json"), "{}");
      Object.assign(fixture.files.paths, {
        runnerDataDirectory: path.join(directory, "home-runner"),
        temporaryDirectory: path.join(directory, "tmp"),
      });
      await mkdir(path.join(directory, "tmp"), { recursive: true, mode: 0o700 });
      const adoptedKey = "z".repeat(43);
      const runProcess = fixture.processes.run.bind(fixture.processes);
      fixture.processes.run = async (spec) => {
        const result = await runProcess(spec);
        const keyFlag = spec.arguments.indexOf("--credential-key-out");
        if (keyFlag !== -1) {
          await writeFile(spec.arguments[keyFlag + 1]!, `${adoptedKey}\n`, { mode: 0o600 });
        }
        return result;
      };
      const input = {
        deploymentId: createId("deployment"),
        name: "Tim’s Opensteer",
        hostInstanceId: createId("hostInstance"),
        transferId: "dtr_1",
        archivePath: "/move/archive",
        arrivedPath: "/move/arrived",
        dataKeyPath: "/move/data-key",
        completionTokenPath: "/move/completion-token",
        fromEpoch: 4,
        runner: {
          runnerId: createId("runner"),
          environmentId: createId("environment"),
          identityDirectory: device,
        },
      };
      await fixture.supervisor.adopt(input);
      expect(shelf.clearForAdoption).toHaveBeenCalledWith(input.deploymentId, input.hostInstanceId);
      expect(fixture.files.manifest).toMatchObject({
        deploymentId: input.deploymentId,
        hostInstanceId: input.hostInstanceId,
        runnerId: input.runner.runnerId,
        environmentId: input.runner.environmentId,
        databaseInitialized: true,
        ownerInitialized: true,
      });
      expect(await readFile(path.join(directory, "home-runner", "identity.json"), "utf8")).toBe(
        "{}",
      );
      const adopt = fixture.processes.specs.find((spec) => spec.arguments.includes("adopt"))!;
      expect(adopt.executable).toBe(fixture.releaseValue.entrypoints.node);
      expect(adopt.arguments).toEqual([
        path.join(fixture.releaseValue.directory, "services", "deployment-transfer.mjs"),
        "adopt",
        "--input",
        "/move/archive",
        "--arrived",
        "/move/arrived",
        "--data-key-file",
        "/move/data-key",
        "--transfer-id",
        "dtr_1",
        "--completion-token-file",
        "/move/completion-token",
        "--from-epoch",
        "4",
        "--credential-key-out",
        path.join(directory, "tmp", "adopted-credential-key"),
        "--promote-runner",
        input.runner.runnerId,
      ]);
      expect(adopt.environment).toMatchObject({
        OPENSTEER_DEPLOYMENT_ID: input.deploymentId,
        OPENSTEER_HOST_INSTANCE_ID: input.hostInstanceId,
        OPENSTEER_MAIN_COMPUTER: "mac",
      });
      expect(adopt.secretInput).toHaveProperty("OPENSTEER_DATABASE_URL");
      expect(adopt.secretInput).not.toHaveProperty("OPENSTEER_PERSONAL_CREDENTIAL_KEY");
      // PostgreSQL ran for the adoption only; the Host never started.
      expect(fixture.lifecycle).toContain("postgresql.spawn");
      expect(fixture.lifecycle).not.toContain("host.spawn");
      expect(fixture.lifecycle).toContain("postgresql.stop");
      expect(fixture.supervisor.status.state).toBe("stopped");
      // The adopted key replaced the placeholder key and the temporary key file was removed.
      expect(fixture.credentials.adoptCredentialKey).toHaveBeenCalledWith(
        expect.objectContaining({ deploymentId: input.deploymentId }),
        expect.anything(),
        adoptedKey,
      );
      await expect(
        readFile(path.join(directory, "tmp", "adopted-credential-key"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
      // On the next start, the Host receives the adopted credential key on its startup pipe.
      await fixture.supervisor.start();
      const hostStart = fixture.processes.specs.find(
        (spec) => spec.component === "host" && !spec.arguments.includes("adopt"),
      );
      expect(hostStart?.secretInput?.OPENSTEER_PERSONAL_CREDENTIAL_KEY).toBe(adoptedKey);
      await fixture.supervisor.stop();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("readies the Home kept here with all that a Host's configuration needs", async () => {
    const configured = deploymentManifest({ databaseInitialized: true, ownerInitialized: true });
    const copyKept = vi.fn(async () => undefined);
    const fixture = supervisorFixture(configured, undefined, undefined, undefined, {
      shelf: { ...fakeShelf(), copyKept } as never,
    });
    const kept = createId("hostInstance");
    const input = {
      deploymentId: configured.deploymentId,
      name: configured.name,
      hostInstanceId: configured.hostInstanceId,
      transferId: "dtr_1",
      archivePath: "/move/archive",
      arrivedPath: "/move/arrived",
      dataKeyPath: "/move/data-key",
      completionTokenPath: "/move/completion-token",
      fromEpoch: 4,
      connectGeneration: 2,
      runner: null,
      kept,
    };
    await fixture.supervisor.adopt(input);
    expect(copyKept).toHaveBeenCalledWith(
      { deploymentId: input.deploymentId, hostInstanceId: kept },
      input.hostInstanceId,
    );
    const restored = fixture.processes.specs.find((spec) => spec.arguments.includes("restored"))!;
    expect(restored.arguments.slice(1)).toEqual([
      "restored",
      "--transfer-id",
      "dtr_1",
      "--completion-token-file",
      "/move/completion-token",
      "--from-epoch",
      "4",
      "--connect-generation",
      "2",
    ]);
    expect(restored.secretInput).not.toHaveProperty("OPENSTEER_PERSONAL_CREDENTIAL_KEY");
    // `deployment-transfer` reads the Host's configuration before anything else.
    const config = parseHostConfig({ ...restored.environment, ...restored.secretInput });
    expect(config.databaseUrl).toContain("postgres");
    await fixture.supervisor.stop();
  });

  it("brings what travels ahead beside Agent home, for as long as one command may run", async () => {
    const agentHome = path.join(await mkdtemp(path.join(tmpdir(), "arriving-")), "Opensteer");
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      shelf: { ...fakeShelf(), agentHome } as never,
    });
    const offer = {
      transferId: "dtr_1",
      deploymentId: createId("deployment"),
      archiveId: "arc_1",
      copies: [],
    };
    const outcomes: (number | Error)[] = [0, new PersonalProcessTimeoutError(600_000), 8, 6, 7, 1];
    const specs: PersonalProcessSpec[] = [];
    fixture.processes.run = async (spec) => {
      specs.push(spec);
      const outcome = outcomes.shift()!;
      if (outcome instanceof Error) throw outcome;
      return { code: outcome, signal: null, stderr: "The line broke", stdout: "" };
    };
    const { signal } = new AbortController();
    const receive = () => fixture.supervisor.receiveArriving(offer, "/move/arrived", signal);
    for (const expected of ["done", "again", "ended", "full", "away"])
      await expect(receive()).resolves.toBe(expected);
    await expect(receive()).rejects.toThrow("The line broke");
    expect(specs[0]).toMatchObject({
      arguments: [
        path.join(fixture.releaseValue.directory, "services", "deployment-transfer.mjs"),
        "receive",
        "--into",
        "/move/arrived",
        "--agent-home",
        agentHome,
      ],
      // What opens the copies goes by standard input alone; this computer's own certificates, as a
      // company's network needs them, count as they do for the Host.
      environment: { NODE_USE_SYSTEM_CA: "1" },
      stdin: JSON.stringify(offer),
    });
    // This Mac's own Home has no part in it.
    expect(fixture.lifecycle).toEqual([]);

    // Only this archive's goes: another's may be all that is left of an Opensteer.
    const archiveId = "arc_0192f4a1-1111-4000-8000-000000000001";
    const other = "arc_0192f4a1-2222-4000-8000-000000000002";
    for (const name of ["", `.arriving-${archiveId}`, `.arriving-${other}`, ".before-hin_1"])
      await mkdir(agentHome + name, { recursive: true });
    await fixture.supervisor.forgetArriving(archiveId);
    expect((await readdir(path.dirname(agentHome))).sort()).toEqual([
      "Opensteer",
      `Opensteer.arriving-${other}`,
      "Opensteer.before-hin_1",
    ]);
    await rm(path.dirname(agentHome), { force: true, recursive: true });
  });

  it("says so when the archive needs a newer Opensteer", async () => {
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      shelf: fakeShelf() as never,
    });
    const run = fixture.processes.run.bind(fixture.processes);
    fixture.processes.run = async (spec) =>
      spec.arguments.includes("adopt")
        ? {
            code: 3,
            signal: null,
            stderr: "Its database was updated by a newer Opensteer",
            stdout: "",
          }
        : run(spec);
    await expect(
      fixture.supervisor.adopt({
        deploymentId: createId("deployment"),
        name: "Opensteer",
        hostInstanceId: createId("hostInstance"),
        transferId: "dtr_1",
        archivePath: "/a",
        arrivedPath: "/f",
        dataKeyPath: "/k",
        completionTokenPath: "/t",
        fromEpoch: 1,
        runner: null,
      }),
    ).rejects.toBeInstanceOf(PersonalAdoptionNeedsUpdateError);
  });

  it("says so when the archive didn't authenticate", async () => {
    const fixture = supervisorFixture(null, undefined, undefined, undefined, {
      shelf: fakeShelf() as never,
    });
    const run = fixture.processes.run.bind(fixture.processes);
    fixture.processes.run = async (spec) =>
      spec.arguments.includes("adopt")
        ? { code: 4, signal: null, stderr: "The archive was altered", stdout: "" }
        : run(spec);
    await expect(
      fixture.supervisor.adopt({
        deploymentId: createId("deployment"),
        name: "Opensteer",
        hostInstanceId: createId("hostInstance"),
        transferId: "dtr_1",
        archivePath: "/a",
        arrivedPath: "/f",
        dataKeyPath: "/k",
        completionTokenPath: "/t",
        fromEpoch: 1,
        runner: null,
      }),
    ).rejects.toBeInstanceOf(PersonalAdoptionArchiveRefusedError);
  });

  it("opens nothing while a move onto this Mac is adopting, not even a fresh Home", async () => {
    for (const existing of [
      // Adoption wrote this Home's record and quit before its database was made.
      { ...deploymentManifest(), databaseInitialized: false, ownerInitialized: false },
      // Adoption set the older Home aside and quit before writing the new record.
      null,
    ]) {
      let held = true;
      const fixture = supervisorFixture(existing, undefined, undefined, undefined, {
        shelf: fakeShelf() as never,
        moveHoldsHome: async () => held,
      });
      await fixture.supervisor.resumeIfConfigured();
      await fixture.supervisor.start();
      expect(fixture.processes.specs).toEqual([]);
      expect(fixture.files.manifest).toEqual(existing);
      expect(fixture.supervisor.status.state).not.toBe("ready");
      // Once the move no longer holds it (its Home is made, and the move starts it), it opens.
      held = false;
      await fixture.supervisor.start();
      expect(fixture.supervisor.status.state).toBe("ready");
      await fixture.supervisor.stop();
    }
  });

  it("asks at once when the running Host says Opensteer moved, and believes its answer alone", async () => {
    let moved = false;
    let asked = 0;
    const heard = deferred<{ deploymentId: string; hostInstanceId: string }>();
    const fixture = supervisorFixture(deploymentManifest(), undefined, undefined, undefined, {
      shelf: fakeShelf() as never,
      supersededPollMs: 60_000,
      superseded: async () => {
        asked += 1;
        return moved;
      },
      onSuperseded: (home) => heard.resolve(home),
    });
    await fixture.supervisor.start();
    const host = childrenOf(fixture, "host")[0]!;
    const before = asked;
    host.stdout.write(`${personalMovedAwayLine}\n`);
    await vi.waitFor(() => expect(asked).toBe(before + 1));
    moved = true;
    host.stdout.write(`${personalMovedAwayLine}\n`);
    await expect(heard.promise).resolves.toMatchObject({ hostInstanceId: expect.any(String) });
    await fixture.supervisor.stop();
  });

  it("opens the cloud route after a move even when the old Runner never confirms shutdown", async () => {
    const existing = deploymentManifest();
    const home = {
      deploymentId: existing.deploymentId,
      hostInstanceId: existing.hostInstanceId,
    };
    const shelf = fakeShelf(home);
    const fixture = supervisorFixture(existing, undefined, undefined, undefined, {
      shelf: shelf as never,
      agentsStoppedSince: () => null,
    });
    const directory = await mkdtemp(path.join(tmpdir(), "moved-runner-"));
    Object.assign(fixture.files.paths, { runnerDataDirectory: directory });
    const spawn = fixture.processes.spawn.bind(fixture.processes);
    vi.spyOn(fixture.processes, "spawn").mockImplementation((spec) => {
      const child = spawn(spec);
      const receipt = spec.environment.OPENSTEER_RUNNER_SHUTDOWN_RECEIPT;
      if (receipt && spec.component === "runner") {
        mkdirSync(path.dirname(receipt), { recursive: true });
        writeFileSync(
          receipt,
          JSON.stringify({ port: 43210, token: crypto.randomUUID(), earlierBootsContained: true }),
        );
      }
      return child;
    });
    try {
      await fixture.supervisor.start();
      // An ordinary stop has its own recovery path. It must not create a pending move.
      await expect(fixture.supervisor.park()).rejects.toThrow("did not stop cleanly");
      await fixture.supervisor.start();
      expect(fixture.supervisor.status.state).toBe("ready");

      const database = fixture.processes.children.findLast(
        (child) => child.component === "postgresql",
      )!;
      const stop = vi.spyOn(database, "terminate").mockRejectedValue(new Error("still running"));
      await expect(fixture.supervisor.retireMoved(home)).rejects.toThrow("did not stop cleanly");
      expect(fixture.catalog.remove).not.toHaveBeenCalled();
      expect(shelf.setAsideMoved).not.toHaveBeenCalled();
      stop.mockRestore();

      await fixture.supervisor.retireMoved(home);
      expect(fixture.catalog.entries).toEqual([]);
      expect(shelf.setAsideMoved).toHaveBeenCalledWith(home);
      expect(fixture.supervisor.status.deploymentId).toBeNull();
      expect(() => fixture.supervisor.assertLocalStartAllowed(home.deploymentId)).toThrow(
        "Couldn't confirm",
      );
      expect(() => fixture.supervisor.assertLocalStartAllowed("another")).not.toThrow();
      await expect(fixture.supervisor.start()).rejects.toThrow("Couldn't confirm");
      expect(fixture.supervisor.status.issue?.repairAction).toBe("restart-opensteer");
      expect(specsOf(fixture, "runner")).toHaveLength(2);
      await expect(fixture.supervisor.stop()).rejects.toThrow("did not stop cleanly");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("hears the running Host say Opensteer moved, then stops it and sets it aside", async () => {
    const existing = deploymentManifest();
    const shelf = fakeShelf({
      deploymentId: existing.deploymentId,
      hostInstanceId: existing.hostInstanceId,
    });
    let moved = false;
    const heard = deferred<{ deploymentId: string; hostInstanceId: string }>();
    const fixture = supervisorFixture(existing, undefined, undefined, undefined, {
      shelf: shelf as never,
      superseded: async () => moved,
      onSuperseded: (home) => heard.resolve(home),
    });
    await fixture.supervisor.start();
    moved = true;
    const home = await heard.promise;
    expect(home).toEqual({
      deploymentId: existing.deploymentId,
      hostInstanceId: existing.hostInstanceId,
    });
    // The person chooses another Opensteer between the look and the removal, which then does nothing.
    fixture.catalog.remove.mockImplementationOnce(async () => {
      fixture.catalog.revision = 8;
      return {} as never;
    });
    await fixture.supervisor.retireMoved(home);
    // Its loopback entry goes before anything reads where this Opensteer is now.
    expect(fixture.catalog.remove.mock.calls).toEqual([
      [existing.deploymentId, 7],
      [existing.deploymentId, 8],
    ]);
    expect(fixture.catalog.entries).toEqual([]);
    expect(shelf.setAsideMoved).toHaveBeenCalledWith(home);
    expect(fixture.catalog.remove.mock.invocationCallOrder[0]).toBeLessThan(
      shelf.setAsideMoved.mock.invocationCallOrder[0]!,
    );
    expect(fixture.supervisor.status).toMatchObject({ deploymentId: null, state: "stopped" });
    expect(fixture.lifecycle).toContain("host.stop");
  });
});

describe("postgresPrivilege", () => {
  it("is elevated for root on Linux and an elevated or system token on Windows only", async () => {
    const groups = (label: string) => async () =>
      `"Everyone","Well-known group","S-1-1-0","Mandatory group"\r\n"Mandatory Label\\Level","Label","${label}",""\r\n`;
    expect(await postgresPrivilege("linux", 0)).toBe("elevated");
    expect(await postgresPrivilege("linux", 1000)).toBe("unprivileged");
    expect(await postgresPrivilege("win32", undefined, groups("S-1-16-12288"))).toBe("elevated");
    expect(await postgresPrivilege("win32", undefined, groups("S-1-16-16384"))).toBe("elevated");
    expect(await postgresPrivilege("win32", undefined, groups("S-1-16-8192"))).toBe("unprivileged");
    // The Mac starts PostgreSQL as it always has, whoever runs it.
    const unread = vi.fn(async () => "");
    expect(await postgresPrivilege("darwin", 0, unread)).toBe("unprivileged");
    expect(unread).not.toHaveBeenCalled();
    expect(elevatedPostgresMessage("win32")).toMatch(/Run as administrator/u);
    expect(elevatedPostgresMessage("linux")).toMatch(/without sudo/u);
  });
});
