import * as stoppedDirectory from "./copy-stopped-directory.js";
import { DesktopBrowserProfileErasure } from "./browser-profile-erasure.js";
import { DesktopHostApiError } from "../connections/desktop-host-api.js";
import { desktopDeploymentPaths } from "../app/application-paths.js";
import {
  verifyDeviceLeaveSignature,
  verifyDeviceSessionBindingSignature,
  verifyPresenceSignature,
} from "@opensteer/runner-auth";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { runnerShutdownProofTimeoutMs } from "@opensteer/runner";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { readMemberships, writeMemberships } from "./device-membership.js";
import { HostTransportError, type DeploymentConnectionSource } from "@opensteer/client/connections";
import { generateKeyPairSync } from "node:crypto";
import {
  signTestDiscoveryEnvelope,
  signTestPersonalAccessRoute,
  testHostAuthorityKeys,
} from "@opensteer/client/test-support";
import { FileRunnerIdentityStore } from "@opensteer/runner-client";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createId,
  RunnerIdSchema,
  DeploymentIdSchema,
  harnessCatalog,
  harnessExecutableEnvironmentVariable,
  shipsHarnessRuntimeBytes,
  shippedHarnessKindRecord,
  shippedHarnessKinds,
  type AuthSessionId,
  type DeploymentId,
  type EnvironmentId,
  type RunnerId,
} from "@opensteer/core";
import type { HostApiClient, HostApiCommandInput } from "@opensteer/protocol";
import { runnerLaunch } from "./runner-launch.js";
import type { DesktopConfiguration } from "../config.js";
import {
  LocalRunnerDeploymentUnavailableError,
  type DesktopLocalRunnerTarget,
  type DesktopLocalRunnerTargetAuthority,
} from "./local-runner-authority.js";
import {
  hostFollows,
  LocalRunnerService,
  type LocalRunnerServiceDependencies,
  type UtilityProcessLike,
} from "./local-runner-service.js";
import { RunnerWorkerSecretsMessageSchema } from "./runner-worker-secrets.js";

const temporaryDirectories: string[] = [];
const createdFixtures: {
  readonly service: LocalRunnerService;
  readonly children: FakeUtilityProcess[];
}[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const entry of createdFixtures.splice(0)) {
    entry.service.dispose();
    const stopping = entry.service.shutdown().catch(() => undefined);
    for (const child of entry.children) {
      if (!child.exited) child.emit("exit", 0);
    }
    await stopping;
  }
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("LocalRunnerService", () => {
  it("cleans up a prepared Account setup locally when issuance never began, including after restart", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://never-issued.opensteer.test");
    targets.source(target.deploymentId, {
      kind: "account",
      issuer: "https://accounts.opensteer.test",
      subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
    });
    const refusal = vi.fn<typeof fetch>(async () =>
      Response.json({ error: "Device leave refused" }, { status: 403 }),
    );
    const first = fixture(config, targets, undefined, undefined, { leaveFetch: refusal });
    const input = {
      deploymentId: target.deploymentId,
      runnerName: "Prepared Mac",
    };
    const original = await first.service.prepareDeviceSetup(input);
    await first.service.shutdown();
    first.service.dispose();
    const restarted = fixture(config, targets, undefined, undefined, { leaveFetch: refusal });
    try {
      await restarted.service.leaveAccountMemberships();
      expect(refusal).not.toHaveBeenCalled();
      expect((await restarted.service.status(target.deploymentId)).membership).toMatchObject({
        state: "removed",
        leaveUnconfirmed: false,
      });
      await restarted.service.setUpDevice(input);
      const next = await restarted.service.prepareDeviceSetup(input);
      expect(next.runnerId).not.toBe(original.runnerId);
    } finally {
      await restarted.service.shutdown();
      restarted.service.dispose();
    }
  });

  it("keeps confirmation retryable and leaveable after runner retries are exhausted and after restart", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://offline-home.opensteer.test");
    const delivered = vi.fn<typeof fetch>(async () => Response.json({ outcome: "removed" }));
    const running = fixture(config, targets, () => 0, undefined, { leaveFetch: delivered });
    const starting = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const first = childAt(running.children, 0);
    connect(first);
    const original = (await starting).runner.runnerId;
    const ending = running.service.sessionLost(target.deploymentId);
    await eventually(() => hasStopMessage(first));
    first.emit("exit", 0);
    await ending;
    for (let attempt = 0; attempt < 6; attempt++) {
      await eventually(() => running.children.length === attempt + 2);
      childAt(running.children, attempt + 1).emit("message", {
        type: "runner.worker.failed",
        message: "Home is offline: runner route is unavailable.",
      });
    }
    await eventually(async () =>
      (await running.service.status(target.deploymentId)).runner.detail.includes(
        "restarted 5 times",
      ),
    );
    expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
      state: "active",
      runnerId: original,
      sessionState: "confirming",
    });
    await expect(running.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow(
      "confirm",
    );
    await running.service.retryDeviceConnection({ deploymentId: target.deploymentId });
    await eventually(() => running.children.length === 8);
    childAt(running.children, 7).emit("message", {
      type: "runner.worker.failed",
      message: "Runner route is still unavailable.",
    });
    await running.service.shutdown();
    running.service.dispose();
    const restarted = fixture(config, targets, () => 60_000, undefined, { leaveFetch: delivered });
    const resuming = restarted.service.startIfEnabled();
    await eventually(() => restarted.children.length === 1);
    childAt(restarted.children, 0).emit("message", {
      type: "runner.worker.failed",
      message: "Home is still offline.",
    });
    await resuming;
    expect((await restarted.service.status(target.deploymentId)).runner.detail).toContain(
      "Home is still offline",
    );
    await expect(restarted.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow(
      "confirm",
    );
    await restarted.service.leaveDeployment({ deploymentId: target.deploymentId });
    expect(delivered).toHaveBeenCalledOnce();
    expect((await restarted.service.status(target.deploymentId)).membership).toMatchObject({
      state: "removed",
      leaveUnconfirmed: false,
    });
    await restarted.service.shutdown();
    restarted.service.dispose();
  });

  it("keeps a locked computer's Runner off an Opensteer of another company, until it joined", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://elsewhere.opensteer.test");
    const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    await mkdir(identityDirectory, { recursive: true });
    writeTestIdentity(identityDirectory, true);
    const sentence = "This computer belongs to another company.";
    let allowed = false;
    const assertMayAttach = vi.fn(async () => {
      if (!allowed) throw new Error(sentence);
    });
    const running = fixture(config, targets, () => 60_000, undefined, { assertMayAttach });
    await running.service.startIfEnabled();
    expect(running.children).toHaveLength(0);
    expect((await running.service.status(target.deploymentId)).runner).toMatchObject({
      detail: sentence,
      state: "failed",
    });
    const input = { deploymentId: target.deploymentId, runnerName: "Work laptop" };
    await expect(running.service.start(input)).rejects.toThrow(sentence);
    await expect(running.service.prepareDeviceSetup(input)).rejects.toThrow(sentence);
    expect(running.children).toHaveLength(0);

    // It joined meanwhile: this app hears so with its next session there.
    allowed = true;
    void running.service.sessionEstablished(target.deploymentId);
    await eventually(() => running.children.length === 1);
    const stopping = running.service.shutdown();
    running.children.forEach((child) => child.kill());
    await stopping;
    running.service.dispose();
  });

  it("confirms membership independently of a browser helper that cannot start", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://helper-failure.opensteer.test");
    const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    await mkdir(identityDirectory, { recursive: true });
    writeTestIdentity(identityDirectory, true);
    const browser = vi.fn<NonNullable<LocalRunnerServiceDependencies["browser"]>>(async () => {
      throw new Error("Browser helper startup failed");
    });
    const running = fixture(config, targets, () => 60_000, browser);
    await running.service.startIfEnabled();
    expect((await running.service.status(target.deploymentId)).runner.detail).toBe(
      "Browser helper startup failed",
    );
    await running.service.sessionLost(target.deploymentId);
    await eventually(() => running.children.length === 1);
    connect(childAt(running.children, 0));
    await eventually(
      async () =>
        (await running.service.status(target.deploymentId)).membership?.sessionState ===
        "sign-in-again",
    );
    expect(browser).toHaveBeenCalledOnce();
    await expect(running.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow(
      "Sign in again",
    );
    const stopping = running.service.shutdown();
    running.children.forEach((child) => child.kill());
    await stopping;
    running.service.dispose();
  });

  it.each(
    ([true, false, null, undefined, { later: 1 }] as const).flatMap((devicesAvailable) =>
      (["leaving it", "signing out of the account"] as const).map((how) => ({
        devicesAvailable,
        how,
      })),
    ),
  )(
    "sends a signed leave on $how, from a file that says devicesAvailable: $devicesAvailable",
    async ({ devicesAvailable, how }) => {
      const directory = await temporaryDirectory();
      const targets = mutableTargetAuthority();
      const target = targets.add("https://earlier.opensteer.test");
      const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
      await mkdir(identityDirectory, { recursive: true });
      writeTestIdentity(identityDirectory, true);
      const { publicKeyPem, runnerId } = JSON.parse(
        await readFile(identityPath(identityDirectory), "utf8"),
      ) as { publicKeyPem: string; runnerId: RunnerId };
      const file = await saveEarlierMembership(directory, target, {
        devicesAvailable,
        provenance: {
          kind: "account",
          issuer: "https://accounts.opensteer.test",
          subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
        },
        runnerId,
      });
      // The catalog no longer lists this Home, so what the file says is all there is.
      targets.remove(target.deploymentId);
      const delivered = vi.fn<typeof fetch>(async () => Response.json({ outcome: "removed" }));
      const running = fixture(await configuration(directory), targets, undefined, undefined, {
        leaveFetch: delivered,
      });
      if (how === "leaving it")
        await running.service.leaveDeployment({ deploymentId: target.deploymentId });
      else await running.service.leaveAccountMemberships();
      expect(delivered).toHaveBeenCalledOnce();
      const [endpoint, request] = delivered.mock.calls[0]!;
      expect(endpoint).toBe(`${target.hostUrl}/v1/runner/leave`);
      const proof = JSON.parse(String(request?.body)) as Parameters<
        typeof verifyDeviceLeaveSignature
      >[1];
      expect(proof).toMatchObject({ deploymentId: target.deploymentId, runnerId });
      expect(verifyDeviceLeaveSignature(publicKeyPem, proof)).toBe(true);
      expect(running.host.api).not.toHaveBeenCalled();
      expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
        state: "removed",
        leaveUnconfirmed: false,
      });
      expect(await readFile(file, "utf8")).not.toContain("devicesAvailable");
      await running.service.shutdown();
      running.service.dispose();
    },
  );

  it("leaves a Home whose address was never saved, and tells it once the catalog lists it", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://unsaved.opensteer.test");
    const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    await mkdir(identityDirectory, { recursive: true });
    writeTestIdentity(identityDirectory, true);
    const { publicKeyPem } = JSON.parse(
      await readFile(identityPath(identityDirectory), "utf8"),
    ) as { publicKeyPem: string };
    const file = path.join(directory, "runner", "desktop-runner.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 4,
        runners: {
          [target.deploymentId]: { enrolled: true, runAgents: false, runnerName: "Saved Mac" },
        },
      }),
      { mode: 0o600 },
    );
    targets.remove(target.deploymentId);
    const delivered = vi.fn<typeof fetch>(async () => Response.json({ outcome: "removed" }));
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      leaveFetch: delivered,
    });
    await running.service.leaveDeployment({ deploymentId: target.deploymentId });
    // It is gone from this Mac at once, and nothing is sent to a Home nobody has verified.
    expect(existsSync(identityPath(identityDirectory))).toBe(false);
    expect(delivered).not.toHaveBeenCalled();
    expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
      state: "leaving",
      leaveUnconfirmed: true,
    });

    targets.restore(target);
    await eventually(
      async () => (await readMemberships(file)).runners[target.deploymentId]?.state === "removed",
    );
    expect(delivered).toHaveBeenCalledOnce();
    expect(
      verifyDeviceLeaveSignature(
        publicKeyPem,
        JSON.parse(String(delivered.mock.calls[0]![1]?.body)),
      ),
    ).toBe(true);
    expect(running.fork).not.toHaveBeenCalled();
    await running.service.shutdown();
    running.service.dispose();
  });

  it("finishes a removal an earlier version left waiting for a sign-in, without blocking rejoin", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://unfinished.opensteer.test");
    const oldId = createId("runner");
    await saveEarlierMembership(directory, target, {
      devicesAvailable: false,
      legacyLeaves: [{ runnerId: oldId, enrollmentId: null, authority: target.authority }],
      runnerId: oldId,
      state: "removed",
    });
    let signedIn = false;
    const removed: string[] = [];
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      revokeLegacyRunner: async (_id, _origin, runnerId) => {
        if (!signedIn) throw new Error("No authenticated session");
        removed.push(runnerId);
      },
    });
    await running.service.startIfEnabled();
    const waiting = await running.service.status(target.deploymentId);
    expect(waiting.membership).toMatchObject({ state: "removed", leaveUnconfirmed: true });
    expect(waiting.runner.detail).toContain("older Host");
    await running.service.setUpDevice({
      deploymentId: target.deploymentId,
      runnerName: "Mac",
    });
    expect((await running.service.status(target.deploymentId)).membership?.leaveUnconfirmed).toBe(
      true,
    );
    signedIn = true;
    const rejoining = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    connect(childAt(running.children, 0));
    expect((await rejoining).membership).toMatchObject({
      state: "active",
      leaveUnconfirmed: false,
    });
    expect(removed).toEqual([oldId]);
    const stopping = running.service.shutdown();
    running.children.forEach((child) => child.kill());
    await stopping;
    running.service.dispose();
  });

  it.each(["retired", "consumed"] as const)(
    "finishes a setup an earlier version left pending as it removed this Mac, when retirement reports %s",
    async (state) => {
      const directory = await temporaryDirectory();
      const targets = mutableTargetAuthority();
      const target = targets.add("https://unfinished-setup.opensteer.test");
      const runnerId = createId("runner");
      const enrollmentId = "unfinished-setup";
      await saveEarlierMembership(directory, target, {
        devicesAvailable: false,
        legacyLeaves: [{ runnerId, enrollmentId, authority: target.authority }],
        pendingEnrollment: { id: enrollmentId, expiresAt: "2099-01-01T00:00:00.000Z" },
        runnerId,
        state: "removed",
      });
      const retireEnrollment = vi.fn(async () => state);
      const revokeLegacyRunner = vi.fn(async () => undefined);
      const running = fixture(await configuration(directory), targets, undefined, undefined, {
        retireEnrollment,
        revokeLegacyRunner,
      });
      await running.service.startIfEnabled();
      expect(retireEnrollment).toHaveBeenCalledExactlyOnceWith(
        target.deploymentId,
        target.hostUrl,
        enrollmentId,
      );
      // Only a token that was used made a device to take away.
      expect(revokeLegacyRunner.mock.calls).toEqual(
        state === "consumed" ? [[target.deploymentId, target.hostUrl, runnerId]] : [],
      );
      expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
        state: "removed",
        leaveUnconfirmed: false,
      });
      await running.service.shutdown();
      running.service.dispose();
    },
  );

  it("migrates a v4 membership beside an empty catalog, waits, and resumes the same key", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://waiting.opensteer.test");
    const config = await configuration(directory);
    const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    await mkdir(identityDirectory, { recursive: true });
    writeTestIdentity(identityDirectory, true);
    const identity = readTestIdentity(identityDirectory)!;
    await writeFile(
      path.join(directory, "runner", "desktop-runner.json"),
      JSON.stringify({
        version: 4,
        runners: {
          [target.deploymentId]: { enrolled: true, runAgents: false, runnerName: "Saved Mac" },
        },
      }),
      { mode: 0o600 },
    );
    targets.remove(target.deploymentId);
    const running = fixture(config, targets);
    await running.service.startIfEnabled();
    expect(running.fork).not.toHaveBeenCalled();
    expect(
      (await readMemberships(path.join(directory, "runner", "desktop-runner.json"))).runners[
        target.deploymentId
      ]?.state,
    ).toBe("active");
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      membership: { state: "waiting" },
      runner: { enrolled: true, runnerId: identity.runnerId },
    });
    targets.restore(target);
    await eventually(() => running.children.length === 1);
    connect(childAt(running.children, 0));
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "running",
    );
    expect(readTestIdentity(identityDirectory)?.runnerId).toBe(identity.runnerId);
  });

  it.each(["unknown", "corrupt"])(
    "fails closed on %s membership storage instead of healing its identity",
    async (kind) => {
      const directory = await temporaryDirectory();
      const targets = mutableTargetAuthority();
      const target = targets.add("https://corrupt.opensteer.test");
      const config = await configuration(directory);
      const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
      await mkdir(identityDirectory, { recursive: true });
      writeTestIdentity(identityDirectory, true);
      const contents = kind === "unknown" ? '{"version":99,"runners":{}}' : "{broken";
      const file = path.join(directory, "runner", "desktop-runner.json");
      await writeFile(file, contents, { mode: 0o600 });
      const running = fixture(config, targets);
      await expect(running.service.startIfEnabled()).rejects.toThrow("incompatible or corrupt");
      expect(running.fork).not.toHaveBeenCalled();
      expect(await readFile(file, "utf8")).toBe(contents);
    },
  );

  it.each(["connected", "revoked"])(
    "heals an enrolled identity with an empty preference: %s",
    async (outcome) => {
      const directory = await temporaryDirectory();
      const targets = mutableTargetAuthority();
      const target = targets.add("https://heal.opensteer.test");
      const config = await configuration(directory);
      const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
      await mkdir(identityDirectory, { recursive: true });
      writeTestIdentity(identityDirectory, true);
      const identity = readTestIdentity(identityDirectory)!;
      await writeFile(
        path.join(directory, "runner", "desktop-runner.json"),
        '{"version":4,"runners":{}}',
        { mode: 0o600 },
      );
      const running = fixture(config, targets);
      const restoring = running.service.startIfEnabled();
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      expect(postedSecrets(child).OPENSTEER_RUNNER_ENROLLMENT_TOKEN).toBeUndefined();
      if (outcome === "connected") connect(child);
      else {
        child.emit("message", { type: "runner.worker.revoked" });
        await eventually(() => hasStopMessage(child));
        child.emit("exit", 0);
      }
      await restoring;
      await eventually(
        async () =>
          (await running.service.status(target.deploymentId)).membership?.state ===
          (outcome === "connected" ? "active" : "removed"),
      );
      if (outcome === "connected")
        expect(readTestIdentity(identityDirectory)?.runnerId).toBe(identity.runnerId);
      else {
        await eventually(() => !existsSync(identityPath(identityDirectory)));
        await running.service.reconcile();
        expect(running.fork).toHaveBeenCalledOnce();
        await expect(running.service.start(startInput(target.deploymentId))).rejects.toThrow(
          "Add it again",
        );
      }
    },
  );

  it("persists signed leave before erasure, resumes both obligations after a crash, and confirms once without runtimes", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://leave.opensteer.test");
    const config = await configuration(directory);
    const erasure = new DesktopBrowserProfileErasure(directory);
    const failedErase = vi
      .spyOn(erasure, "erase")
      .mockRejectedValueOnce(new Error("Simulated crash before erasure"));
    const offline = vi.fn<typeof fetch>(async () => {
      throw new Error("offline");
    });
    const running = fixture(config, targets, undefined, undefined, {
      profileErasure: erasure,
      leaveFetch: offline,
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const publicKey = JSON.parse(await readFile(identityPath(child.dataDirectory), "utf8"))
      .publicKeyPem as string;
    const leaving = running.service.leaveDeployment({ deploymentId: target.deploymentId });
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await expect(leaving).rejects.toThrow("Simulated crash");
    const file = path.join(directory, "runner", "desktop-runner.json");
    const record = (await readMemberships(file)).runners[target.deploymentId]!;
    expect(record).toMatchObject({ state: "leaving", erasePending: true });
    expect(verifyDeviceLeaveSignature(publicKey, record.leaveProof!)).toBe(true);
    expect(failedErase).toHaveBeenCalledOnce();
    expect(existsSync(identityPath(child.dataDirectory))).toBe(true);
    await running.service.shutdown();
    running.service.dispose();
    targets.remove(target.deploymentId);
    const delivered = vi.fn<typeof fetch>(async () => Response.json({ outcome: "removed" }));
    const browser = vi.fn<NonNullable<LocalRunnerServiceDependencies["browser"]>>();
    const computerUse = fakeComputerUse();
    const restarted = fixture(config, targets, undefined, browser, {
      leaveFetch: delivered,
      computerUse,
    });
    await restarted.service.startIfEnabled();
    expect(restarted.fork).not.toHaveBeenCalled();
    expect(browser).not.toHaveBeenCalled();
    expect(computerUse.startForSlot).not.toHaveBeenCalled();
    expect(delivered).toHaveBeenCalledOnce();
    expect(JSON.parse(String(delivered.mock.calls[0]?.[1]?.body))).toEqual(record.leaveProof);
    expect(existsSync(identityPath(child.dataDirectory))).toBe(false);
    await expect(restarted.service.status(target.deploymentId)).resolves.toMatchObject({
      membership: { state: "removed", leaveUnconfirmed: false },
    });
    await restarted.service.reconcile();
    expect(delivered).toHaveBeenCalledOnce();
    await restarted.service.shutdown();
    restarted.service.dispose();
  });

  it("keeps pending leave unconfirmed across restarts and rejects malformed confirmation", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://unconfirmed.opensteer.test");
    const config = await configuration(directory);
    const delivered = vi.fn<typeof fetch>(async () => Response.json({ wrong: true }));
    const running = fixture(config, targets, undefined, undefined, { leaveFetch: delivered });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const leaving = running.service.leaveDeployment({ deploymentId: target.deploymentId });
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await leaving;
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      membership: { state: "leaving", leaveUnconfirmed: true },
    });
    await running.service.shutdown();
    running.service.dispose();
    delivered.mockResolvedValue(Response.json({ outcome: "removed" }));
    const restarted = fixture(config, targets, undefined, undefined, { leaveFetch: delivered });
    await restarted.service.startIfEnabled();
    expect(restarted.fork).not.toHaveBeenCalled();
    expect(delivered).toHaveBeenCalledTimes(2);
    await expect(restarted.service.status(target.deploymentId)).resolves.toMatchObject({
      membership: { state: "removed", leaveUnconfirmed: false },
    });
    await restarted.service.shutdown();
    restarted.service.dispose();
  });

  it("leaves only outgoing Account memberships even after their catalog entries disappear", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const oldAccount = {
      kind: "account" as const,
      issuer: "https://accounts.opensteer.test",
      subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
    };
    const nextAccount = {
      ...oldAccount,
      subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
    };
    const outgoing = targets.add("https://outgoing.opensteer.test");
    const incoming = targets.add("https://incoming.opensteer.test");
    const manual = targets.add("https://manual.opensteer.test");
    targets.source(outgoing.deploymentId, oldAccount);
    targets.source(incoming.deploymentId, nextAccount);
    const config = await configuration(directory);
    const delivered = vi.fn<typeof fetch>(async () => Response.json({ outcome: "removed" }));
    const running = fixture(config, targets, undefined, undefined, { leaveFetch: delivered });
    const starts = [outgoing, incoming, manual].map((target) =>
      running.service.start(startInput(target.deploymentId)),
    );
    await eventually(() => running.children.length === 3);
    running.children.forEach((child) => connect(child));
    await Promise.all(starts);
    targets.remove(outgoing.deploymentId);
    expect(
      (await running.service.accountSignOutPreview()).map(({ deploymentId }) => deploymentId),
    ).toContain(outgoing.deploymentId);
    await eventually(() => hasStopMessage(childFor(running.children, outgoing.hostUrl)));
    childFor(running.children, outgoing.hostUrl).emit("exit", 0);
    await running.service.leaveAccountMemberships(nextAccount);
    expect(delivered).toHaveBeenCalledOnce();
    await expect(running.service.status(outgoing.deploymentId)).resolves.toMatchObject({
      membership: { state: "removed" },
    });
    for (const target of [incoming, manual])
      await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
        membership: { state: "active" },
        runner: { state: "running" },
      });
    const signingOut = running.service.leaveAccountMemberships();
    await eventually(() => hasStopMessage(childFor(running.children, incoming.hostUrl)));
    childFor(running.children, incoming.hostUrl).emit("exit", 0);
    await signingOut;
    expect(delivered).toHaveBeenCalledTimes(2);
    expect(hasStopMessage(childFor(running.children, manual.hostUrl))).toBe(false);
  });

  it("proves presence on the main Mac with its main computer's key, binding the window's session first", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const home = targets.add("https://main-mac.opensteer.test");
    const config = await configuration(directory);
    const key = generateKeyPairSync("ed25519");
    const publicKeyPem = key.publicKey.export({ format: "pem", type: "spki" }).toString();
    const runnerId = RunnerIdSchema.parse(createId("runner"));
    const session: FakeSession = {
      id: createId("authSession"),
      deviceId: null,
      expiresAt: "2099-01-01T00:00:00.000Z",
      absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
    };
    const running = fixture(config, targets, undefined, undefined, {
      currentSession: async () => session,
      mainComputer: async (deploymentId) =>
        deploymentId === home.deploymentId
          ? { runnerId, privateKey: key.privateKey, origin: home.hostUrl }
          : null,
    });
    // Not this window's session: nothing signs.
    await expect(
      running.service.presenceSigner(home.deploymentId, createId("authSession")),
    ).resolves.toBeNull();
    const sign = await running.service.presenceSigner(home.deploymentId, session.id);
    expect(sign).not.toBeNull();
    const [bind] = running.host.binds;
    expect(bind).toMatchObject({ deploymentId: home.deploymentId, machineId: runnerId });
    expect(
      verifyDeviceSessionBindingSignature(publicKeyPem, {
        ...bind!.proof,
        deploymentId: home.deploymentId,
        runnerId,
        sessionId: session.id,
      }),
    ).toBe(true);
    const proof = sign!({ command: "machine.revoke", inputDigest: "digest" });
    expect(
      verifyPresenceSignature(publicKeyPem, {
        deploymentId: home.deploymentId,
        sessionId: session.id,
        command: "machine.revoke",
        inputDigest: "digest",
        ...proof,
      }),
    ).toBe(true);
    // Bound once: the next proof signs without binding again.
    await running.service.presenceSigner(home.deploymentId, session.id);
    expect(running.host.binds).toHaveLength(1);
  });

  it("binds its own session with only this Deployment's key and keeps removed attempts fenced until explicit setup", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const first = targets.add("https://binding.opensteer.test");
    const second = targets.add("https://other-binding.opensteer.test");
    const config = await configuration(directory);
    const fence = vi.fn();
    const clear = vi.fn(async () => undefined);
    const running = fixture(config, targets, undefined, undefined, {
      fenceDeployment: fence,
      clearDeploymentSession: clear,
    });
    const starts = [first, second].map((target) =>
      running.service.start(startInput(target.deploymentId)),
    );
    await eventually(() => running.children.length === 2);
    running.children.forEach((child) => connect(child));
    await Promise.all(starts);
    const firstChild = childFor(running.children, first.hostUrl);
    const identity = JSON.parse(await readFile(identityPath(firstChild.dataDirectory), "utf8")) as {
      runnerId: string;
      publicKeyPem: string;
    };
    await expect(running.service.bindDeviceSession(first.deploymentId)).resolves.toBe("bound");
    expect(running.host.binds).toHaveLength(1);
    const [bind] = running.host.binds;
    expect(bind).toMatchObject({
      deploymentId: first.deploymentId,
      origin: first.hostUrl,
      machineId: identity.runnerId,
    });
    expect(
      verifyDeviceSessionBindingSignature(identity.publicKeyPem, {
        ...bind!.proof,
        deploymentId: first.deploymentId,
        runnerId: identity.runnerId,
        sessionId: bind!.sessionId,
      }),
    ).toBe(true);
    expect(
      (await readMemberships(path.join(directory, "runner", "desktop-runner.json"))).runners[
        first.deploymentId
      ]?.boundSession?.id,
    ).toBe(bind!.sessionId);
    await expect(running.service.bindDeviceSession(first.deploymentId)).resolves.toBe(
      "already-bound",
    );
    expect(running.host.binds).toHaveLength(1);
    const removing = running.service.markRemoved(first.deploymentId);
    expect(fence).toHaveBeenCalledWith(first.deploymentId);
    await eventually(() => hasStopMessage(firstChild));
    firstChild.emit("exit", 0);
    await removing;
    expect(clear).toHaveBeenCalledWith(first.deploymentId);
    await expect(running.service.assertSessionAllowed(first.deploymentId)).rejects.toThrow(
      "Add it again",
    );
    await expect(running.service.bindDeviceSession(first.deploymentId)).rejects.toThrow(
      "devices right now",
    );
    expect(running.host.binds).toHaveLength(1);
    await expect(
      running.service.assertSessionAllowed(second.deploymentId),
    ).resolves.toBeUndefined();
    const removed = await running.service.status(first.deploymentId);
    await running.service.setUpDevice({
      deploymentId: first.deploymentId,
      runnerName: "Rejoined",
    });
    await expect(running.service.assertSessionAllowed(first.deploymentId)).resolves.toBeUndefined();
    expect(
      (await running.service.status(first.deploymentId)).membership?.generation,
    ).toBeGreaterThan(removed.membership!.generation);
  });

  it("automatically binds on sessionEstablished with transient retry, surfaces bind-failed, and recovers on retryDeviceConnection", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://auto-bind.opensteer.test");
    let bindMode: "transient-once" | "terminal" | "succeed" = "transient-once";
    let transientThrown = false;
    const running = fixture(config, targets, undefined, undefined, {
      bindRetryDelaysMs: [5, 10],
      bindReply: async () => {
        if (bindMode === "transient-once" && !transientThrown) {
          transientThrown = true;
          throw new DesktopHostApiError({
            code: "unreachable",
            message: "Temporary Host hiccup",
            retryable: true,
          });
        }
        if (bindMode === "terminal") {
          throw new DesktopHostApiError({
            code: "forbidden",
            message: "This sign-in cannot be bound.",
            retryable: false,
          });
        }
      },
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    connect(childAt(running.children, 0));
    await start;

    // 1. Transient error on first attempt retries automatically and converges to ready without any renderer call.
    await running.service.sessionEstablished(target.deploymentId);
    await eventually(
      async () =>
        (await running.service.status(target.deploymentId)).membership?.sessionState === "ready" &&
        running.host.binds.filter((entry) => entry.deploymentId === target.deploymentId).length >=
          2,
    );

    // 2. Terminal error on a new unbound session surfaces `bind-failed` + `sessionDetail`, and retryDeviceConnection recovers it.
    bindMode = "terminal";
    // Reset current session binding by enrolling a fresh target for terminal test.
    const failing = targets.add("https://terminal-bind.opensteer.test");
    const failingStart = running.service.start(startInput(failing.deploymentId));
    await eventually(() => running.children.length === 2);
    connect(childFor(running.children, failing.hostUrl));
    await failingStart;

    await running.service.sessionEstablished(failing.deploymentId);
    const failedStatus = await running.service.status(failing.deploymentId);
    expect(failedStatus.membership?.sessionState).toBe("bind-failed");
    expect(failedStatus.membership?.sessionDetail).toContain("cannot be bound");

    bindMode = "succeed";
    await running.service.retryDeviceConnection({ deploymentId: failing.deploymentId });
    expect((await running.service.status(failing.deploymentId)).membership?.sessionState).toBe(
      "ready",
    );

    // 3. A prepared-but-not-enrolled device (abandoned setup) must NOT attempt session binding.
    const preparedOnly = targets.add("https://prepared-only.opensteer.test");
    await running.service.prepareDeviceSetup({
      deploymentId: preparedOnly.deploymentId,
      runnerName: "Abandoned Mac",
    });
    const bindsBeforePrepared = running.host.binds.length;
    await running.service.sessionEstablished(preparedOnly.deploymentId);
    expect(running.host.binds.length).toBe(bindsBeforePrepared);
    expect((await running.service.status(preparedOnly.deploymentId)).membership?.sessionState).toBe(
      "ready",
    );
  });

  it("proves the sign-in that took the place of the one it had just read, once and no more", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://replaced-sign-in.opensteer.test");
    const signIn = (): FakeSession => ({
      id: createId("authSession"),
      deviceId: null,
      expiresAt: "2099-01-01T00:00:00.000Z",
      absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
    });
    const [before, after] = [signIn(), signIn()];
    let reads = 0;
    let refused = 0;
    let alwaysAnother = false;
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      // Read once, then replaced before the proof arrives.
      currentSession: async () => (alwaysAnother ? signIn() : ++reads === 1 ? before : after),
      bindReply: async () => {
        if (!alwaysAnother && ++refused > 1) return;
        return { code: "forbidden", message: "Device session binding refused", retryable: false };
      },
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    connect(childAt(running.children, 0));
    await start;
    await running.service.sessionEstablished(target.deploymentId);
    expect((await running.service.status(target.deploymentId)).membership?.sessionState).toBe(
      "ready",
    );
    expect(after.deviceId).toBe(running.host.binds.at(-1)!.machineId);
    expect(running.host.binds).toHaveLength(2);

    // A new sign-in every time, and each refused: it is told, not tried without end.
    alwaysAnother = true;
    await expect(running.service.bindDeviceSession(target.deploymentId)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(running.host.binds).toHaveLength(4);
  });

  it("retires only the setup token handed to main before clearing its session, even while the worker connects", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://pending-setup.opensteer.test");
    const order: string[] = [];
    const retiring = vi.fn(async () => {
      order.push("retire");
      return "retired" as const;
    });
    const clearing = vi.fn(async () => {
      order.push("clear");
    });
    const delivered = vi.fn<typeof fetch>(async () => Response.json({ outcome: "removed" }));
    const running = fixture(config, targets, undefined, undefined, {
      retireEnrollment: retiring,
      clearDeploymentSession: clearing,
      leaveFetch: delivered,
    });
    const issuance = {
      type: "runner.enrollment.createLocal" as const,
      token: "e".repeat(64),
      enrollmentId: "own-setup",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    const mint = {
      type: "runner.enrollment.createLocal" as const,
      name: "Mac",
      allowedModules: ["shell" as const],
      idempotencyKey: "self-setup",
    };
    await running.service.observeHostCommand(target.deploymentId, mint, issuance);
    await running.service.observeHostCommand(target.deploymentId, mint, {
      ...issuance,
      enrollmentId: "for-another-computer",
      token: "x".repeat(64),
    });
    const start = running.service
      .start(startInput(target.deploymentId))
      .catch((error: unknown) => error);
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    const leaving = running.service.leaveDeployment({ deploymentId: target.deploymentId });
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await leaving;
    await start;
    expect(retiring).toHaveBeenCalledExactlyOnceWith(
      target.deploymentId,
      target.hostUrl,
      "own-setup",
    );
    expect(order[0]).toBe("retire");
    expect(order).toContain("clear");
    expect(delivered).toHaveBeenCalledOnce();
    expect((await running.service.status(target.deploymentId)).membership?.state).toBe("removed");
    await running.service.shutdown();
    running.service.dispose();
  });

  it("keeps leave unconfirmed until a pending enrollment expires when retirement cannot reach the Host", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://pending-expiry.opensteer.test");
    const delivered = vi.fn<typeof fetch>(async () => Response.json({ outcome: "removed" }));
    const retiring = vi.fn(async () => {
      throw new Error("offline");
    });
    const running = fixture(config, targets, undefined, undefined, {
      retireEnrollment: retiring,
      leaveFetch: delivered,
    });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await running.service.observeHostCommand(
      target.deploymentId,
      {
        type: "runner.enrollment.createLocal",
        name: "Mac",
        allowedModules: ["shell"],
        idempotencyKey: "self-setup",
      },
      {
        type: "runner.enrollment.createLocal",
        token: "e".repeat(64),
        enrollmentId: "own-setup",
        expiresAt,
      },
    );
    const start = running.service
      .start(startInput(target.deploymentId))
      .catch((error: unknown) => error);
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    const leaving = running.service.leaveDeployment({ deploymentId: target.deploymentId });
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await leaving;
    await start;
    expect(delivered).not.toHaveBeenCalled();
    expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
      state: "leaving",
      leaveUnconfirmed: true,
    });
    await running.service.shutdown();
    running.service.dispose();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.parse(expiresAt) + 1);
      const restarted = fixture(config, targets, undefined, undefined, {
        leaveFetch: delivered,
        retireEnrollment: retiring,
      });
      await restarted.service.startIfEnabled();
      expect(restarted.fork).not.toHaveBeenCalled();
      expect(delivered).toHaveBeenCalledOnce();
      expect((await restarted.service.status(target.deploymentId)).membership?.state).toBe(
        "removed",
      );
      await restarted.service.shutdown();
      restarted.service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "confirms session loss with the Runner, never a cached deadline: expired %s",
    async (expired) => {
      const directory = await temporaryDirectory();
      const config = await configuration(directory);
      const targets = mutableTargetAuthority();
      const target = targets.add("https://session-ended.opensteer.test");
      const running = fixture(config, targets);
      const start = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      connect(child);
      await start;
      const before = await readFile(identityPath(child.dataDirectory), "utf8");
      const profiles = desktopDeploymentPaths(
        directory,
        target.deploymentId,
      ).browserProfilesDirectory;
      await mkdir(profiles, { recursive: true });
      await writeFile(path.join(profiles, "saved-profile"), "keep");
      const runnerId = readTestIdentity(child.dataDirectory)!.runnerId;
      await running.service.bindDeviceSession(target.deploymentId);
      if (expired) vi.useFakeTimers({ toFake: ["Date"] });
      try {
        if (expired) vi.setSystemTime(new Date("2099-01-02T00:00:00.000Z"));
        const ending = running.service.sessionLost(target.deploymentId);
        await eventually(() => hasStopMessage(child));
        child.emit("exit", 0);
        await ending;
        expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
          state: "active",
          sessionState: "confirming",
        });
        await expect(running.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow(
          "confirm",
        );
        expect(await readFile(identityPath(child.dataDirectory), "utf8")).toBe(before);
        expect(await readFile(path.join(profiles, "saved-profile"), "utf8")).toBe("keep");
        await eventually(() => running.children.length === 2);
        connect(childAt(running.children, 1));
        await eventually(
          async () =>
            (await running.service.status(target.deploymentId)).runner.state === "running",
        );
        if (expired) {
          expect((await running.service.status(target.deploymentId)).membership?.sessionState).toBe(
            "sign-in-again",
          );
          await expect(running.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow();
        } else {
          await expect(
            running.service.assertSessionAllowed(target.deploymentId),
          ).resolves.toBeUndefined();
        }
        expect(await readFile(path.join(profiles, "saved-profile"), "utf8")).toBe("keep");
        const resumed = await running.service.setUpDevice({
          deploymentId: target.deploymentId,
          runnerName: "Same Mac",
        });
        expect(resumed.membership?.runnerId).toBe(runnerId);
      } finally {
        vi.useRealTimers();
        const stopped = running.service.shutdown();
        running.children.forEach((child) => child.kill());
        await stopped;
        running.service.dispose();
      }
    },
  );

  it("does not take a first sign-in for a lost session, so a Mac that Opensteer moved away from gets in", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://first-session.opensteer.test");
    const running = fixture(config, targets);
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const sessionState = async () =>
      (await running.service.status(target.deploymentId)).membership?.sessionState;
    const none = { holdsSession: async () => false };
    try {
      // The menu bar asks before the session is made, and is refused.
      await running.service.sessionLost(target.deploymentId, none);
      expect(await sessionState()).toBe("ready");
      expect(hasStopMessage(child)).toBe(false);
      await expect(
        running.service.assertSessionAllowed(target.deploymentId),
      ).resolves.toBeUndefined();

      // One that was bound is lost, also once this Mac holds nothing of it any more.
      await running.service.bindDeviceSession(target.deploymentId);
      const ending = running.service.sessionLost(target.deploymentId, none);
      await eventually(() => hasStopMessage(child));
      child.emit("exit", 0);
      await ending;
      expect(await sessionState()).toBe("confirming");
      await eventually(() => running.children.length === 2);
      connect(childAt(running.children, 1));
      await eventually(
        async () => (await running.service.status(target.deploymentId)).runner.state === "running",
      );
      expect(await sessionState()).toBe("ready");
      await running.service.sessionLost(target.deploymentId, none);
      expect(await sessionState()).toBe("sign-in-again");

      // The person presses Sign in: the refusals before the new session stop nothing.
      await running.service.setUpDevice({
        deploymentId: target.deploymentId,
        runnerName: "Same Mac",
      });
      await running.service.sessionLost(target.deploymentId, none);
      expect(await sessionState()).toBe("ready");
      await expect(
        running.service.assertSessionAllowed(target.deploymentId),
      ).resolves.toBeUndefined();

      // The new session is one that can be lost again: it is confirmed, not asked for at once.
      const again = childAt(running.children, running.children.length - 1);
      const lost = running.service.sessionLost(target.deploymentId, {
        holdsSession: async () => true,
        stillSignedIn: async () => {
          throw new Error("Unreachable");
        },
      });
      await eventually(() => hasStopMessage(again));
      again.emit("exit", 0);
      await lost;
      expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
        state: "active",
        sessionState: "confirming",
      });
      const count = running.children.length;
      await eventually(
        () =>
          running.children.length > count || !hasStopMessage(childAt(running.children, count - 1)),
      );
      connect(childAt(running.children, running.children.length - 1));
      await eventually(
        async () => (await running.service.status(target.deploymentId)).runner.state === "running",
      );
      expect(await sessionState()).toBe("ready");
    } finally {
      const stopped = running.service.shutdown();
      running.children.forEach((each) => each.kill());
      await stopped;
      running.service.dispose();
    }
  });

  it("asks for sign-in, not another confirmation, when the session still fails after the Runner confirmed membership", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://confirm-loop.opensteer.test");
    const running = fixture(config, targets);
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const runnerId = readTestIdentity(child.dataDirectory)!.runnerId;
    await running.service.bindDeviceSession(target.deploymentId);
    try {
      const ending = running.service.sessionLost(target.deploymentId);
      await eventually(() => hasStopMessage(child));
      child.emit("exit", 0);
      await ending;
      await eventually(() => running.children.length === 2);
      connect(childAt(running.children, 1));
      await eventually(
        async () => (await running.service.status(target.deploymentId)).runner.state === "running",
      );
      await expect(
        running.service.assertSessionAllowed(target.deploymentId),
      ).resolves.toBeUndefined();

      // The reopened Deployment still has no working session, reported at once
      // by more than one HostSession and by both the ended and unauthorized arms.
      await Promise.all([
        running.service.sessionLost(target.deploymentId),
        running.service.sessionLost(target.deploymentId),
        running.service.sessionLost(target.deploymentId),
      ]);
      await running.service.sessionLost(target.deploymentId);
      expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
        state: "active",
        runnerId,
        sessionState: "sign-in-again",
      });
      await expect(running.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow(
        "Sign in again",
      );
      // No further confirmation Runner was started, and the identity was kept.
      expect(running.children).toHaveLength(2);
      expect(hasStopMessage(childAt(running.children, 1))).toBe(false);

      const resumed = await running.service.setUpDevice({
        deploymentId: target.deploymentId,
        runnerName: "Same Mac",
      });
      expect(resumed.membership).toMatchObject({ runnerId, sessionState: "ready" });
    } finally {
      const stopped = running.service.shutdown();
      running.children.forEach((child) => child.kill());
      await stopped;
      running.service.dispose();
    }
  });

  it("confirms membership again for a later session loss once a session was bound, even after the Runner reconnects", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://confirm-reconnect.opensteer.test");
    const running = fixture(config, targets);
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    await running.service.bindDeviceSession(target.deploymentId);
    try {
      const ending = running.service.sessionLost(target.deploymentId);
      await eventually(() => hasStopMessage(child));
      child.emit("exit", 0);
      await ending;
      await eventually(() => running.children.length === 2);
      const confirming = childAt(running.children, 1);
      connect(confirming);
      await eventually(
        async () => (await running.service.status(target.deploymentId)).runner.state === "running",
      );
      // A working session is proved, then the same worker reconnects.
      await running.service.bindDeviceSession(target.deploymentId);
      confirming.emit("message", { type: "runner.worker.reconnecting" });
      await eventually(
        async () => (await running.service.status(target.deploymentId)).runner.state === "starting",
      );
      connect(confirming);
      // Running again only once the reconnect's connected handler has finished.
      await eventually(
        async () => (await running.service.status(target.deploymentId)).runner.state === "running",
      );
      const later = running.service.sessionLost(target.deploymentId);
      await eventually(() => hasStopMessage(confirming));
      confirming.emit("exit", 0);
      await later;
      expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
        state: "active",
        sessionState: "confirming",
      });
    } finally {
      const stopped = running.service.shutdown();
      running.children.forEach((child) => child.kill());
      await stopped;
      running.service.dispose();
    }
  });

  it("connects again from a removed membership an earlier build left confirming", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://removed-confirming.opensteer.test");
    const running = fixture(config, targets);
    const input = {
      deploymentId: target.deploymentId,
      runnerName: "Prepared Mac",
    };
    try {
      await running.service.prepareDeviceSetup(input);
      await running.service.markRemoved(target.deploymentId);
      const file = path.join(directory, "runner", "desktop-runner.json");
      const raw = JSON.parse(await readFile(file, "utf8")) as {
        runners: Record<string, Record<string, unknown>>;
      };
      raw.runners[target.deploymentId] = {
        ...raw.runners[target.deploymentId],
        confirmingSession: true,
        needsSignIn: true,
      };
      await writeFile(file, `${JSON.stringify(raw)}\n`, { mode: 0o600 });
      expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
        state: "removed",
        sessionState: "ready",
      });
      const resumed = await running.service.setUpDevice(input);
      expect(resumed.membership?.state).toBe("active");
      expect((await readMemberships(file)).runners[target.deploymentId]).toMatchObject({
        state: "active",
        confirmingSession: false,
        needsSignIn: false,
      });
    } finally {
      await running.service.shutdown();
      running.service.dispose();
    }
  });

  it("after a restore, binds a new session with its own key by itself while the account is signed in here", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://restored.opensteer.test");
    const cleared: string[] = [];
    const fresh = (): FakeSession => ({
      id: createId("authSession"),
      deviceId: null,
      expiresAt: "2099-01-01T00:00:00.000Z",
      absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
    });
    let session = fresh();
    const running = fixture(config, targets, undefined, undefined, {
      // A session cleared here is a new one the next time: the account signs this Mac in again.
      clearDeploymentSession: async (id) => {
        cleared.push(id);
        session = fresh();
      },
      currentSession: async () => session,
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const runnerId = readTestIdentity(child.dataDirectory)!.runnerId;
    await running.service.bindDeviceSession(target.deploymentId);
    try {
      // The Mac's old session ended with the restore: the confirmation it starts is answered by
      // the Host keeping this device but wanting a new sign-in.
      const ending = running.service.sessionLost(target.deploymentId);
      await eventually(() => hasStopMessage(child));
      child.emit("exit", 0);
      await ending;
      await eventually(() => running.children.length === 2);
      const confirming = childAt(running.children, 1);
      confirming.emit("message", { type: "runner.worker.sign-in-required" });
      confirming.emit("message", { type: "runner.worker.sign-in-required" });
      await eventually(() => running.host.binds.length === 2);
      expect(running.host.binds[1]).toMatchObject({ machineId: runnerId, sessionId: session.id });
      expect(session.id).not.toBe(running.host.binds[0]?.sessionId);
      expect(cleared).toContain(target.deploymentId);
      // The Host receives the bind before the Mac has saved the new session.
      await eventually(
        async () =>
          (await readMemberships(path.join(directory, "runner", "desktop-runner.json"))).runners[
            target.deploymentId
          ]?.boundSession?.id === session.id,
      );
      await eventually(
        async () =>
          (await running.service.status(target.deploymentId)).membership?.sessionState === "ready",
      );
      await expect(
        running.service.assertSessionAllowed(target.deploymentId),
      ).resolves.toBeUndefined();
    } finally {
      const stopped = running.service.shutdown();
      running.children.forEach((child) => child.kill());
      await stopped;
      running.service.dispose();
    }
  });

  /** Added after the copy an Opensteer was restored from: that Opensteer has never heard of it. */
  async function addedAfterTheCopy(
    options: {
      readonly sessionEnds?: string;
      /** While its Runner stops, before this Mac counts as not added. */
      readonly whileStopping?: (service: LocalRunnerService, id: DeploymentId) => Promise<unknown>;
    } = {},
  ) {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://restored-without-it.opensteer.test");
    const passwords = fakePasswords();
    const session: FakeSession = {
      id: createId("authSession"),
      deviceId: null,
      expiresAt: options.sessionEnds ?? "2099-01-01T00:00:00.000Z",
      absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
    };
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      currentSession: async () => session,
      passwords,
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    await running.service.bindDeviceSession(target.deploymentId);
    const before = readTestIdentity(child.dataDirectory)!;
    const profile = path.join(child.dataDirectory, "kept-by-this-mac");
    await writeFile(profile, "a sign-in");
    const ending = running.service.sessionLost(target.deploymentId);
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await ending;
    await eventually(() => running.children.length === 2);
    const confirming = childAt(running.children, 1);
    confirming.emit("message", { type: "runner.worker.not-recognized" });
    await eventually(() => hasStopMessage(confirming));
    const meanwhile = options.whileStopping?.(running.service, target.deploymentId);
    confirming.emit("exit", 0);
    await meanwhile;
    await eventually(
      async () =>
        (await running.service.status(target.deploymentId)).membership?.sessionState !==
        "confirming",
    );
    const file = path.join(directory, "runner", "desktop-runner.json");
    return {
      before,
      passwords,
      profile,
      row: async () => (await readMemberships(file)).runners[target.deploymentId]!,
      running,
      stop: async () => {
        const stopped = running.service.shutdown();
        running.children.forEach((each) => each.kill());
        await stopped;
        running.service.dispose();
      },
      target,
    };
  }

  it("is added again with the key and everything it holds, where a restored Host never heard of it", async () => {
    const mac = await addedAfterTheCopy();
    const { deploymentId } = mac.target;
    const { service, children } = mac.running;
    try {
      // The page opens on the person's own sign-in and offers to add this Mac.
      expect((await service.status(deploymentId)).membership).toMatchObject({
        state: "active",
        enrolled: false,
        runnerId: null,
        sessionState: "ready",
      });
      await expect(service.assertSessionAllowed(deploymentId)).resolves.toBeUndefined();

      const prepared = await service.prepareDeviceSetup({ deploymentId, runnerName: "Studio Mac" });
      expect(prepared.runnerId).toBe(mac.before.runnerId);
      const receipt = {
        type: "runner.enrollment.createLocal" as const,
        token: "r".repeat(64),
        enrollmentId: "added-again",
        expiresAt: "2099-01-01T00:00:00.000Z",
      };
      await service.observeHostCommand(
        deploymentId,
        {
          type: receipt.type,
          allowedModules: ["shell"],
          name: "Studio Mac",
          idempotencyKey: "again",
          preparedIdentity: prepared,
        },
        receipt,
      );
      const adding = service.setUpDevice({
        deploymentId,
        enrollmentToken: receipt.token,
        runnerName: "Studio Mac",
      });
      await eventually(() => children.length === 3);
      connect(childAt(children, 2));
      expect((await adding).membership).toMatchObject({
        state: "active",
        enrolled: true,
        runnerId: mac.before.runnerId,
      });

      expect(readTestIdentity(childAt(children, 2).dataDirectory)).toEqual(mac.before);
      await expect(readFile(mac.profile, "utf8")).resolves.toBe("a sign-in");
      expect(mac.passwords.eraseVault).not.toHaveBeenCalled();
      expect(await mac.row()).toMatchObject({ state: "active", erasePending: false });
    } finally {
      await mac.stop();
    }
  });

  it("still asks its person to sign in first where that was due and it isn't recognized", async () => {
    const mac = await addedAfterTheCopy({ sessionEnds: "2020-01-01T00:00:00.000Z" });
    const { deploymentId } = mac.target;
    const { service } = mac.running;
    try {
      expect((await service.status(deploymentId)).membership).toMatchObject({
        state: "active",
        enrolled: false,
        sessionState: "sign-in-again",
      });
      await expect(service.assertSessionAllowed(deploymentId)).rejects.toThrow();
      const input = { deploymentId, runnerName: "Studio Mac" };
      await expect(service.prepareDeviceSetup(input)).rejects.toThrow("sign-in");

      // Their sign-in opens the page, which then offers to add this Mac.
      expect((await service.setUpDevice(input)).membership).toMatchObject({
        enrolled: false,
        sessionState: "ready",
      });
      expect((await service.prepareDeviceSetup(input)).runnerId).toBe(mac.before.runnerId);
    } finally {
      await mac.stop();
    }
  });

  /** Its Runner hears it first; only then does the page lose its session there. */
  async function refusedBeforeTheSessionIsLost(sessionEnds: string) {
    const targets = mutableTargetAuthority();
    const target = targets.add("https://restored-runner-first.opensteer.test");
    const session: FakeSession = {
      id: createId("authSession"),
      deviceId: null,
      expiresAt: sessionEnds,
      absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
    };
    const running = fixture(
      await configuration(await temporaryDirectory()),
      targets,
      undefined,
      undefined,
      { currentSession: async () => session },
    );
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    await running.service.bindDeviceSession(target.deploymentId);
    return {
      child,
      deploymentId: target.deploymentId,
      refuse: async () => {
        child.emit("message", { type: "runner.worker.not-recognized" });
        await eventually(() => hasStopMessage(child));
        child.emit("exit", 0);
        await eventually(
          async () =>
            (await running.service.status(target.deploymentId)).membership?.enrolled === false,
        );
      },
      service: running.service,
      stop: async () => {
        const stopped = running.service.shutdown();
        running.children.forEach((each) => each.kill());
        await stopped;
        running.service.dispose();
      },
    };
  }

  it.each([
    { session: "still valid here", ends: "2099-01-01T00:00:00.000Z", shows: "ready" },
    { session: "over", ends: "2020-01-01T00:00:00.000Z", shows: "sign-in-again" },
  ] as const)(
    "can be added again where the page loses its session after the Runner wasn't recognized, a session $session",
    async ({ ends, shows }) => {
      const mac = await refusedBeforeTheSessionIsLost(ends);
      const input = { deploymentId: mac.deploymentId, runnerName: "Studio Mac" };
      try {
        await mac.refuse();
        await mac.service.sessionLost(mac.deploymentId);
        expect((await mac.service.status(mac.deploymentId)).membership).toMatchObject({
          enrolled: false,
          sessionState: shows,
        });
        if (shows === "sign-in-again") {
          await expect(mac.service.assertSessionAllowed(mac.deploymentId)).rejects.toThrow();
          await mac.service.setUpDevice(input);
        }
        await expect(mac.service.assertSessionAllowed(mac.deploymentId)).resolves.toBeUndefined();
        await expect(mac.service.prepareDeviceSetup(input)).resolves.toMatchObject({
          runnerId: readTestIdentity(mac.child.dataDirectory)!.runnerId,
        });
      } finally {
        await mac.stop();
      }
    },
  );

  it("can be added again where both happen at once", async () => {
    const mac = await refusedBeforeTheSessionIsLost("2099-01-01T00:00:00.000Z");
    try {
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<boolean>();
      const losing = mac.service.sessionLost(mac.deploymentId, {
        runsElsewhere: () => {
          asked.resolve();
          return answer.promise;
        },
      });
      await asked.promise;
      mac.child.emit("message", { type: "runner.worker.not-recognized" });
      answer.resolve(false);
      await eventually(() => hasStopMessage(mac.child));
      mac.child.emit("exit", 0);
      await losing;
      await eventually(
        async () =>
          (await mac.service.status(mac.deploymentId)).membership?.sessionState === "ready",
      );
      await expect(
        mac.service.prepareDeviceSetup({
          deploymentId: mac.deploymentId,
          runnerName: "Studio Mac",
        }),
      ).resolves.toBeDefined();
    } finally {
      await mac.stop();
    }
  });

  it("stays removed where the removal comes while it finds out it isn't recognized", async () => {
    const mac = await addedAfterTheCopy({
      whileStopping: async (service, id) => service.markRemoved(id),
    });
    const { deploymentId } = mac.target;
    const { service } = mac.running;
    try {
      const status = await service.status(deploymentId);
      expect(status.membership).toMatchObject({ state: "removed" });
      expect(status.runner.detail).not.toContain("nothing here was deleted");
      await expect(service.assertSessionAllowed(deploymentId)).rejects.toThrow("was removed");
      expect(mac.passwords.erased).toEqual(["vault-a"]);

      // Set up again, it is a new device: nothing of the old mark is left on it.
      await service.setUpDevice({ deploymentId, runnerName: "Studio Mac" });
      const added = service.start(startInput(deploymentId));
      await eventually(() => mac.running.children.length === 3);
      connect(childAt(mac.running.children, 2));
      expect((await added).membership).toMatchObject({ state: "active", enrolled: true });
    } finally {
      await mac.stop();
    }
  });

  it("waits for its person where it isn't recognized, and asks once more when they try again", async () => {
    const mac = await addedAfterTheCopy();
    const { deploymentId } = mac.target;
    const { service, children } = mac.running;
    try {
      await service.reconcile();
      await service.wakeDeployment(deploymentId);
      expect(children).toHaveLength(2);

      // Its Opensteer may have been put right meanwhile: then it is a device there as before.
      await service.retryDeviceConnection({ deploymentId });
      await eventually(() => children.length === 3);
      connect(childAt(children, 2));
      await eventually(
        async () => (await service.status(deploymentId)).membership?.enrolled === true,
      );
      expect(mac.passwords.eraseVault).not.toHaveBeenCalled();
    } finally {
      await mac.stop();
    }
  });

  describe("while the Host is still starting after a restore", () => {
    const missing = {
      code: "not_found",
      message: "This feature isn’t available on the computer your agents run on.",
      reason: "unsupported",
      retryable: false,
    };
    const unreachable = {
      code: "internal",
      message: "This Opensteer could not be reached.",
      reason: "transport-unreachable",
      retryable: true,
    };

    /** A device whose Runner the restored Host refuses. `answers` are what the Host says to each bind. */
    async function restored(answers: (typeof missing | Error)[]) {
      const targets = mutableTargetAuthority();
      const target = targets.add("https://restored-starting.opensteer.test");
      let refusing = false;
      const fresh = (): FakeSession => ({
        id: createId("authSession"),
        deviceId: null,
        expiresAt: "2099-01-01T00:00:00.000Z",
        absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
      });
      let session = fresh();
      const running = fixture(
        await configuration(await temporaryDirectory()),
        targets,
        undefined,
        undefined,
        {
          bindReply: async () => {
            const answer = refusing ? answers.shift() : undefined;
            if (answer instanceof Error) throw answer;
            return answer;
          },
          bindRetryDelaysMs: [1, 1],
          clearDeploymentSession: async () => {
            session = fresh();
          },
          currentSession: async () => session,
        },
      );
      const start = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      connect(child);
      await start;
      await running.service.bindDeviceSession(target.deploymentId);
      const bound = running.host.binds.length;
      refusing = true;
      const seen = new Set<string | undefined>();
      const state = async () => {
        const now = (await running.service.status(target.deploymentId)).membership?.sessionState;
        seen.add(now);
        return now;
      };
      return {
        attempts: () => running.host.binds.length - bound,
        close: async () => {
          const stopped = running.service.shutdown();
          running.children.forEach((one) => one.kill());
          await stopped;
          running.service.dispose();
        },
        refuse: () => child.emit("message", { type: "runner.worker.sign-in-required" }),
        seen,
        state,
      };
    }

    it("comes back by itself once the Host answers, and asks nobody", async () => {
      const device = await restored([missing, unreachable]);
      try {
        device.refuse();
        await eventually(async () => {
          await device.state();
          return device.attempts() === 3;
        });
        await eventually(async () => (await device.state()) === "ready");
        expect(device.seen).not.toContain("sign-in-again");
      } finally {
        await device.close();
      }
    });

    it("goes on trying however long the Host takes, with one refusal of its Runner or more", async () => {
      const device = await restored(Array.from({ length: 7 }, () => missing));
      try {
        device.refuse();
        await eventually(async () => {
          await device.state();
          return device.attempts() >= 4;
        });
        device.refuse();
        await eventually(async () => {
          await device.state();
          return device.attempts() === 8;
        });
        expect(await device.state()).toBe("ready");
        expect(device.seen).not.toContain("sign-in-again");
      } finally {
        await device.close();
      }
    });

    it("takes a route that changed under a try for no answer at all", async () => {
      const device = await restored([new HostTransportError("deployment-changed")]);
      try {
        device.refuse();
        await eventually(async () => {
          await device.state();
          return device.attempts() === 2;
        });
        expect(await device.state()).toBe("ready");
        expect(device.seen).not.toContain("sign-in-again");
      } finally {
        await device.close();
      }
    });

    it("asks the person at once when the Host says no", async () => {
      const device = await restored([
        { ...missing, code: "forbidden", message: "Device session binding refused" },
      ]);
      try {
        device.refuse();
        await eventually(async () => (await device.state()) === "sign-in-again");
        expect(device.attempts()).toBe(1);
      } finally {
        await device.close();
      }
    });
  });

  describe("when Opensteer switches to another computer", () => {
    /**
     * A Mac that is a device of an Opensteer of the account, signed in and bound there. `answers`
     * are what the computer it switched to says to each bind before it takes one.
     */
    async function device(answers: Error[] = [], bindRetryDelaysMs = [5, 5]) {
      const directory = await temporaryDirectory();
      const targets = mutableTargetAuthority();
      const account = {
        kind: "account",
        issuer: "https://accounts.opensteer.test",
        subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
      } as const satisfies DeploymentConnectionSource;
      const target = targets.add("https://switching.opensteer.test");
      targets.source(target.deploymentId, account);
      const fresh = (): FakeSession => ({
        id: createId("authSession"),
        deviceId: null,
        expiresAt: "2099-01-01T00:00:00.000Z",
        absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
      });
      let session = fresh();
      const running = fixture(await configuration(directory), targets, undefined, undefined, {
        bindReply: async () => {
          const answer = running.children.length > 1 ? answers.shift() : undefined;
          if (answer) throw answer;
          return undefined;
        },
        bindRetryDelaysMs,
        clearDeploymentSession: async () => {
          cleared += 1;
          session = fresh();
        },
        currentSession: async () => session,
      });
      let cleared = 0;
      const start = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      connect(child);
      await start;
      await running.service.bindDeviceSession(target.deploymentId);
      expect(running.host.binds).toHaveLength(1);
      const state = async () =>
        (await running.service.status(target.deploymentId)).membership?.sessionState;
      return {
        child,
        cleared: () => cleared,
        /** The Runner that came back is connected, and what follows from that was decided. */
        connected: () =>
          eventually(
            async () =>
              (await running.service.status(target.deploymentId)).runner.state === "running",
          ),
        deploymentId: target.deploymentId,
        running,
        state,
        lose: async (from: typeof child) => {
          const ending = running.service.sessionLost(target.deploymentId);
          await eventually(() => hasStopMessage(from));
          from.emit("exit", 0);
          await ending;
        },
        /** The account names the computer Opensteer runs on now, which has a key of its own. */
        switched: () => {
          const document = {
            ...target.authority.document,
            hostInstanceId: createId("hostInstance"),
          };
          targets.restore({
            ...target,
            source: account,
            authority: signTestDiscoveryEnvelope(document, testHostAuthorityKeys()),
            key: `${target.deploymentId}:2`,
          });
        },
        close: async () => {
          const stopped = running.service.shutdown();
          running.children.forEach((one) => one.kill());
          await stopped;
          running.service.dispose();
        },
      };
    }

    it.each(["refuses this Mac's session first", "hears from this Mac's Runner first"])(
      "signs in there by itself, where the new computer %s",
      async (order) => {
        const { child, close, lose, running, state, switched } = await device();
        try {
          if (order.startsWith("refuses")) await lose(child);
          switched();
          if (!order.startsWith("refuses")) {
            await eventually(() => hasStopMessage(child));
            child.emit("exit", 0);
          }
          await eventually(() => running.children.length === 2);
          connect(childAt(running.children, 1));
          await eventually(() => running.host.binds.length === 2);
          expect(running.host.binds[1]!.sessionId).not.toBe(running.host.binds[0]!.sessionId);
          await eventually(async () => (await state()) === "ready");
        } finally {
          await close();
        }
      },
    );

    it("waits for a new computer that is still starting, and takes its 401 meanwhile for no loss", async () => {
      const { child, close, deploymentId, running, state, switched } = await device(
        Array.from({ length: 6 }, () => new HostTransportError("unreachable")),
      );
      const seen = new Set<string | undefined>();
      try {
        switched();
        await eventually(() => hasStopMessage(child));
        child.emit("exit", 0);
        await eventually(() => running.children.length === 2);
        const there = childAt(running.children, 1);
        connect(there);
        await eventually(() => running.host.binds.length === 2);
        // Longer than the few tries whose pace is given: nothing else begins them anew here.
        await eventually(async () => {
          seen.add(await state());
          // Told after the last try signed it in, it would be a real loss.
          if (running.host.binds.length === 8) return true;
          // It has no session of this Mac's yet, and says so to everything else.
          await running.service.sessionLost(deploymentId);
          return false;
        });
        await eventually(async () => (await state()) === "ready");
        expect(seen).not.toContain("sign-in-again");
        expect(seen).not.toContain("confirming");
        expect(hasStopMessage(there)).toBe(false);
      } finally {
        await close();
      }
    });

    /** It has switched, and the first try to sign in there failed. The next one is a minute away. */
    async function waitingForTheNextTry() {
      const mac = await device([new HostTransportError("unreachable")], [60_000]);
      mac.switched();
      await eventually(() => hasStopMessage(mac.child));
      mac.child.emit("exit", 0);
      await eventually(() => mac.running.children.length === 2);
      const there = childAt(mac.running.children, 1);
      connect(there);
      await eventually(() => mac.running.host.binds.length === 2);
      await mac.connected();
      return { ...mac, there };
    }

    it("hears of a loss again once the person's own try has signed it in", async () => {
      const { close, deploymentId, lose, running, state, there } = await waitingForTheNextTry();
      try {
        await running.service.retryDeviceConnection({ deploymentId });
        expect(running.host.binds).toHaveLength(3);
        await eventually(async () => (await state()) === "ready");
        await lose(there);
        expect(await state()).not.toBe("ready");
        expect(running.host.binds).toHaveLength(3);
      } finally {
        await close();
      }
    });

    it("hears of a loss again once it was removed and added anew", async () => {
      const { close, deploymentId, lose, running, state, there } = await waitingForTheNextTry();
      try {
        const removed = running.service.markRemoved(deploymentId);
        await eventually(() => hasStopMessage(there));
        there.emit("exit", 0);
        await removed;
        await running.service.setUpDevice({ deploymentId, runnerName: "Studio Mac" });
        const added = running.service.start(startInput(deploymentId));
        await eventually(() => running.children.length === 3);
        const anew = childAt(running.children, 2);
        connect(anew);
        await added;
        await running.service.bindDeviceSession(deploymentId);
        await eventually(async () => (await state()) === "ready");
        await lose(anew);
        expect(await state()).not.toBe("ready");
      } finally {
        await close();
      }
    });

    it("loses nothing where another computer refuses it before the account names that one", async () => {
      const { child, close, deploymentId, running, state, switched } = await device();
      try {
        // As it is for real: the answer comes from the new computer, and this Mac knows only the old.
        await running.service.sessionLost(deploymentId, { runsElsewhere: async () => true });
        expect(hasStopMessage(child)).toBe(false);
        expect(await state()).toBe("ready");
        switched();
        await eventually(() => hasStopMessage(child));
        child.emit("exit", 0);
        await eventually(() => running.children.length === 2);
        connect(childAt(running.children, 1));
        await eventually(() => running.host.binds.length === 2);
        await eventually(async () => (await state()) === "ready");
      } finally {
        await close();
      }
    });

    it("leaves a session alone that the same computer had ended, though nobody has asked yet", async () => {
      const { child, close, connected, deploymentId, lose, running, state, switched } =
        await device();
      try {
        await lose(child);
        await eventually(() => running.children.length === 2);
        const confirming = childAt(running.children, 1);
        connect(confirming);
        await connected();
        switched();
        await eventually(() => hasStopMessage(confirming));
        confirming.emit("exit", 0);
        await eventually(() => running.children.length === 3);
        connect(childAt(running.children, 2));
        await connected();
        await running.service.sessionLost(deploymentId);
        expect(await state()).toBe("sign-in-again");
        expect(running.host.binds).toHaveLength(1);
      } finally {
        await close();
      }
    });

    it("forgets the switch with the membership: a Mac removed there and added again keeps its session", async () => {
      const { child, cleared, close, deploymentId, running, switched } = await device();
      try {
        switched();
        await eventually(() => hasStopMessage(child));
        child.emit("exit", 0);
        await eventually(() => running.children.length === 2);
        const refused = childAt(running.children, 1);
        refused.emit("message", { type: "runner.worker.revoked" });
        await eventually(() => hasStopMessage(refused));
        refused.emit("exit", 0);
        await eventually(
          async () => (await running.service.status(deploymentId)).membership?.state === "removed",
        );
        await running.service.setUpDevice({ deploymentId, runnerName: "Prepared Mac" });
        const again = running.service.start(startInput(deploymentId));
        await eventually(() => running.children.length === 3);
        const before = cleared();
        connect(childAt(running.children, 2));
        await again;
        await running.service.bindDeviceSession(deploymentId);
        expect(cleared()).toBe(before);
      } finally {
        await close();
      }
    });

    it("asks as before where the same computer ended the session, also once it switches later", async () => {
      const { child, close, connected, deploymentId, lose, running, state, switched } =
        await device();
      try {
        await lose(child);
        await eventually(() => running.children.length === 2);
        const confirming = childAt(running.children, 1);
        connect(confirming);
        await connected();
        expect(await state()).toBe("ready");
        await running.service.sessionLost(deploymentId);
        expect(await state()).toBe("sign-in-again");
        switched();
        await eventually(() => hasStopMessage(confirming));
        confirming.emit("exit", 0);
        await eventually(() => running.children.length === 3);
        connect(childAt(running.children, 2));
        await connected();
        expect(await state()).toBe("sign-in-again");
        expect(running.host.binds).toHaveLength(1);
      } finally {
        await close();
      }
    });
  });

  it("does not turn a delayed restore reply into a sign-in prompt after shutdown", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://restored-late.opensteer.test");
    const reply = Promise.withResolvers<void>();
    const fence = vi.fn();
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      bindReply: () => reply.promise,
      fenceDeployment: fence,
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    try {
      child.emit("message", { type: "runner.worker.sign-in-required" });
      await eventually(() => running.host.binds.length === 1);
      // Join the pending bind so we know when its late answer has been handled.
      const pending = running.service.bindDeviceSession(target.deploymentId);
      const stopped = running.service.shutdown();
      child.kill();
      await stopped;
      fence.mockClear();
      reply.resolve();
      await expect(pending).rejects.toThrow("before session binding completed");
      expect(fence).not.toHaveBeenCalled();
    } finally {
      reply.resolve();
      running.service.dispose();
    }
  });

  it("after a restore, asks to sign in again when nothing is signed in here, and never for a removed Mac", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://restored-signed-out.opensteer.test");
    const removed = targets.add("https://restored-removed.opensteer.test");
    const running = fixture(config, targets, undefined, undefined, {
      currentSession: async () => null,
    });
    try {
      const start = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      connect(child);
      await start;
      child.emit("message", { type: "runner.worker.sign-in-required" });
      await eventually(
        async () =>
          (await running.service.status(target.deploymentId)).membership?.sessionState ===
          "sign-in-again",
      );
      expect(running.host.binds).toEqual([]);

      // Removal reached this Mac: it erased its key and left, so nothing signs it in again.
      const removing = running.service.start(startInput(removed.deploymentId));
      await eventually(() => running.children.length === 2);
      const gone = childAt(running.children, 1);
      connect(gone);
      await removing;
      gone.emit("message", { type: "runner.worker.revoked" });
      await eventually(
        async () =>
          (await running.service.status(removed.deploymentId)).membership?.state === "removed",
      );
      gone.emit("message", { type: "runner.worker.sign-in-required" });
      await eventually(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return (await running.service.status(removed.deploymentId)).membership?.state === "removed";
      });
      expect(running.host.binds).toEqual([]);
    } finally {
      const stopped = running.service.shutdown();
      running.children.forEach((child) => child.kill());
      await stopped;
      running.service.dispose();
    }
  });

  it("keeps a new session opened during the copy of the former main computer", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const { deploymentId } = targets.add("https://moved.opensteer.test");
    const source = path.join(directory, "moved", "runner");
    await mkdir(source, { recursive: true });
    writeTestIdentity(source, true);
    const input = { deploymentId, identityDirectory: source, runnerName: "Mac" };
    let session: string | null = "former";
    const clearDeploymentSession = vi.fn(async () => {
      session = null;
    });
    const copy = stoppedDirectory.copyStoppedDirectory;
    const allowStartup = vi.fn(() => {
      expect(session).toBeNull();
    });
    const copying = vi
      .spyOn(stoppedDirectory, "copyStoppedDirectory")
      .mockImplementation(async (...args) => {
        expect(allowStartup).toHaveBeenCalledOnce();
        expect(session).toBeNull();
        session = "new";
        await copy(...args);
      });
    const running = fixture(config, targets, undefined, undefined, { clearDeploymentSession });
    try {
      await running.service.continueAsDevice({ ...input, onSessionCleared: allowStartup });
      expect(session).toBe("new");
      await running.service.continueAsDevice(input);
      expect(clearDeploymentSession).toHaveBeenCalledExactlyOnceWith(deploymentId);
      expect(session).toBe("new");
    } finally {
      copying.mockRestore();
      const stopped = running.service.shutdown();
      running.children.forEach((child) => child.kill());
      await stopped;
      running.service.dispose();
    }
  });

  it("recovers the same identity after a quit between clearing the old session and publishing the copy", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const { deploymentId } = targets.add("https://moved.opensteer.test");
    const source = path.join(directory, "moved", "runner");
    const live = path.join(config.localExecution.dataDirectory, "deployments", deploymentId);
    await mkdir(source, { recursive: true });
    writeTestIdentity(source, true);
    const former = readTestIdentity(source)!;
    const input = { deploymentId, identityDirectory: source, runnerName: "Mac" };
    const clearDeploymentSession = vi.fn(async () => undefined);
    const first = fixture(config, targets, undefined, undefined, { clearDeploymentSession });
    const copying = vi
      .spyOn(stoppedDirectory, "copyStoppedDirectory")
      .mockRejectedValueOnce(new Error("quit"));
    try {
      await expect(first.service.continueAsDevice(input)).rejects.toThrow("quit");
      expect(clearDeploymentSession).toHaveBeenCalledExactlyOnceWith(deploymentId);
      expect(existsSync(live)).toBe(false);
      expect(readTestIdentity(source)).toEqual(former);
    } finally {
      copying.mockRestore();
      await first.service.shutdown();
      first.service.dispose();
    }
    const restarted = fixture(config, targets);
    try {
      await restarted.service.continueAsDevice(input);
      expect(readTestIdentity(live)).toEqual(former);
      expect([...(await restarted.service.joinedDeploymentIds())]).toEqual([deploymentId]);
    } finally {
      const stopped = restarted.service.shutdown();
      restarted.children.forEach((child) => child.kill());
      await stopped;
      restarted.service.dispose();
    }
  });

  it("retries a former main copy without publishing an unfinished identity or old scratch files", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const { deploymentId } = targets.add("https://moved.opensteer.test");
    const source = path.join(directory, "moved", "runner");
    const live = path.join(config.localExecution.dataDirectory, "deployments", deploymentId);
    const state = path.join("private", "harness-state");
    const scratch = ["agent-home-copy", "agent-home-pack", "protocol-logs"];
    for (const folder of [state, ...scratch]) {
      await mkdir(path.join(source, folder), { recursive: true });
      await writeFile(path.join(source, folder, "work"), "whole");
    }
    writeTestIdentity(source, true);
    // A quit after copying the identity but before finishing the rest of the Runner.
    const partial = `${live}.copying`;
    await mkdir(path.join(partial, state), { recursive: true });
    await cp(identityPath(source), identityPath(partial));
    await writeFile(path.join(partial, state, "work"), "half");
    // Older apps could also leave files in place without an identity.
    await mkdir(path.join(live, state), { recursive: true });
    await writeFile(path.join(live, state, "work"), "old fragment");
    const running = fixture(config, targets);
    try {
      await running.service.continueAsDevice({
        deploymentId,
        identityDirectory: source,
        runnerName: "Mac",
      });
      expect(existsSync(partial)).toBe(false);
      expect(readTestIdentity(live)).toEqual(readTestIdentity(source));
      expect(await readFile(path.join(live, state, "work"), "utf8")).toBe("whole");
      await writeFile(path.join(live, state, "work"), "changed");
      expect(await readFile(path.join(source, state, "work"), "utf8")).toBe("whole");
      for (const folder of scratch) {
        expect(existsSync(path.join(live, folder))).toBe(false);
        expect(await readFile(path.join(source, folder, "work"), "utf8")).toBe("whole");
      }
    } finally {
      const stopped = running.service.shutdown();
      running.children.forEach((child) => child.kill());
      await stopped;
      running.service.dispose();
    }
  });

  it.each(["prepare", "start"])(
    "keeps one identity when %s overlaps the former main copy",
    async (operation) => {
      const directory = await temporaryDirectory();
      const config = await configuration(directory);
      const targets = mutableTargetAuthority();
      const { deploymentId } = targets.add("https://moved.opensteer.test");
      const source = path.join(directory, "moved", "runner");
      const live = path.join(config.localExecution.dataDirectory, "deployments", deploymentId);
      await mkdir(source, { recursive: true });
      writeTestIdentity(source, true);
      const former = readTestIdentity(source)!;
      const copying = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const running = fixture(config, targets, undefined, undefined, {
        inspectIdentity: async (location) => {
          const found = readTestIdentity(location);
          if (location === live && !found) {
            copying.resolve();
            await resume.promise;
          }
          return found;
        },
      });
      const input = { deploymentId, runnerName: "Studio Mac" };
      const handoff = running.service.continueAsDevice({ ...input, identityDirectory: source });
      try {
        await copying.promise;
        const resolve = vi.spyOn(targets, "resolve");
        const identity = vi.spyOn(FileRunnerIdentityStore.prototype, "loadOrCreate");
        const adding =
          operation === "prepare"
            ? running.service.prepareDeviceSetup(input)
            : running.service.start(input);
        try {
          await eventually(() => resolve.mock.calls.length > 0);
          expect(identity).not.toHaveBeenCalled();
        } finally {
          identity.mockRestore();
          resume.resolve();
          await handoff;
          await eventually(() => running.children.length > 0);
          connect(childAt(running.children, 0));
          const result = await adding;
          expect("runner" in result ? result.runner.runnerId : result.runnerId).toBe(
            former.runnerId,
          );
        }
        await running.service.reconcile();
        expect([...(await running.service.joinedDeploymentIds())]).toEqual([deploymentId]);
        expect(running.children).toHaveLength(1);
        expect(readTestIdentity(live)).toEqual(former);
      } finally {
        resume.resolve();
        const stopped = running.service.shutdown();
        running.children.forEach((child) => child.kill());
        await stopped;
        running.service.dispose();
      }
    },
  );

  it("keeps the moved device enrolled while local work waits for a restart", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://moved.opensteer.test");
    const movedRunner = path.join(directory, "moved", "runner");
    await mkdir(movedRunner, { recursive: true });
    writeTestIdentity(movedRunner, true);
    const browser = vi.fn<NonNullable<LocalRunnerServiceDependencies["browser"]>>(async () => {
      throw new Error("Unexpected browser launch");
    });
    const restartDelay = vi.fn(() => 60_000);
    const clearDeploymentSession = vi.fn(async () => undefined);
    const running = fixture(config, targets, restartDelay, browser, {
      clearDeploymentSession,
      assertStartAllowed: () => {
        throw new Error("Restart Opensteer to run tasks here.");
      },
    });
    try {
      await running.service.continueAsDevice({
        deploymentId: target.deploymentId,
        identityDirectory: movedRunner,
        runnerName: "Studio Mac",
      });
      // Only the stale session may go. Repeating the handoff after the cloud opens must
      // keep the new session, since it owns the unsent copy of a message from the pause.
      expect(clearDeploymentSession).toHaveBeenCalledExactlyOnceWith(target.deploymentId);
      await running.service.continueAsDevice({
        deploymentId: target.deploymentId,
        identityDirectory: movedRunner,
        runnerName: "Studio Mac",
      });
      expect(clearDeploymentSession).toHaveBeenCalledOnce();
      await running.service.reconcile();
      const status = await running.service.status(target.deploymentId);
      expect(status.membership).toMatchObject({
        state: "active",
        runnerId: readTestIdentity(movedRunner)!.runnerId,
      });
      expect(status.runner.enrolled).toBe(true);
      expect(browser).not.toHaveBeenCalled();
      expect(running.children).toHaveLength(0);
      expect(status.runner.detail).toBe("Restart Opensteer to run tasks here.");
      expect(restartDelay).not.toHaveBeenCalled();

      // A request left before sign-in. By the time its 401 arrives, the Home
      // accepts the new session, even though the Mac has yet to bind it.
      const holdsSession = async () => true;
      const stillSignedIn = vi.fn(async () => true);
      await running.service.sessionLost(target.deploymentId, { holdsSession, stillSignedIn });
      await expect(
        running.service.assertSessionAllowed(target.deploymentId),
      ).resolves.toBeUndefined();
      expect(clearDeploymentSession).toHaveBeenCalledOnce();
      expect(running.children).toHaveLength(0);
      expect((await running.service.status(target.deploymentId)).runner.detail).toBe(
        "Restart Opensteer to run tasks here.",
      );

      // Once bound, its loss requires confirmation even if a cookie is present.
      await running.service.bindDeviceSession(target.deploymentId);
      await running.service.sessionLost(target.deploymentId, { holdsSession, stillSignedIn });
      expect(stillSignedIn).toHaveBeenCalledOnce();
      await expect(running.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow(
        "Waiting for this Mac",
      );
      expect(running.children).toHaveLength(0);
    } finally {
      await running.service.shutdown();
      running.service.dispose();
    }
  });

  it("carries on as the same device of an Opensteer that moved away from this Mac", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://moved.opensteer.test");
    // The old Home's own Runner, in the copy set aside when Opensteer moved.
    const movedRunner = path.join(directory, "moved", "runner");
    await mkdir(movedRunner, { recursive: true });
    writeTestIdentity(movedRunner, true);
    const former = readTestIdentity(movedRunner)!;
    // It was a device of it once before, was the main computer again, and still holds that session.
    let holdsSession = true;
    const running = fixture(config, targets, undefined, undefined, {
      clearDeploymentSession: async () => {
        holdsSession = false;
      },
    });
    try {
      await running.service.continueAsDevice({
        deploymentId: target.deploymentId,
        identityDirectory: movedRunner,
        runnerName: "Studio Mac",
      });
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      // Its own identity, enrolled already: no enrollment and no new key.
      expect(readTestIdentity(child.dataDirectory)).toEqual(former);
      expect(child.environment).not.toHaveProperty("OPENSTEER_ENROLLMENT_TOKEN");
      connect(child);
      expect([...(await running.service.joinedDeploymentIds())]).toEqual([target.deploymentId]);
      await eventually(
        async () => (await running.service.status(target.deploymentId)).runner.state === "running",
      );
      expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
        state: "active",
        runnerId: former.runnerId,
        sessionState: "ready",
      });
      // The new Home refuses the first requests, sent before this Mac has a session there.
      await running.service.sessionLost(target.deploymentId, {
        holdsSession: async () => holdsSession,
      });
      expect((await running.service.status(target.deploymentId)).membership).toMatchObject({
        sessionState: "ready",
      });
      // Copied, never moved: the copy set aside keeps it too. Asking again changes nothing.
      expect(readTestIdentity(movedRunner)).toEqual(former);
      await running.service.continueAsDevice({
        deploymentId: target.deploymentId,
        identityDirectory: movedRunner,
        runnerName: "Studio Mac",
      });
      expect(running.children).toHaveLength(1);
      // There it was "Main computer". One of several now, it goes by its own name.
      // A rename that failed is tried again with the session bound by then.
      running.host.names.set(former.runnerId, "Main computer");
      running.host.renames.refuse = 1;
      const bind = () => running.service.bindDeviceSession(target.deploymentId);
      await expect(bind()).resolves.toBe("bound");
      await eventually(() => running.host.renames.refuse === 0);
      expect(running.host.names.get(former.runnerId)).toBe("Main computer");
      await expect(bind()).resolves.toBe("already-bound");
      await eventually(() => running.host.names.get(former.runnerId) === "Studio Mac");
    } finally {
      const stopped = running.service.shutdown();
      running.children.forEach((child) => child.kill());
      await stopped;
      running.service.dispose();
    }
  });

  it("leaves a device the name its owner gave it", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://named.opensteer.test");
    const running = fixture(config, targets);
    try {
      const start = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      connect(child);
      await start;
      const { runnerId } = readTestIdentity(child.dataDirectory)!;
      running.host.names.set(runnerId, "The one in the kitchen");
      const readBefore = running.host.reads.machines;
      await running.service.bindDeviceSession(target.deploymentId);
      await eventually(() => running.host.reads.machines > readBefore);
    } finally {
      const stopped = running.service.shutdown();
      running.children.forEach((child) => child.kill());
      await stopped;
      running.service.dispose();
    }
    expect([...running.host.names.values()]).toEqual(["The one in the kitchen"]);
  });

  it("ends a device membership without erasing anything once a Change makes this Mac the main computer", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://promoted.opensteer.test");
    const running = fixture(config, targets);
    try {
      const start = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      connect(child);
      await start;
      const runnerId = readTestIdentity(child.dataDirectory)!.runnerId;
      await running.service.becameMain(target.deploymentId, createId("runner"));
      expect([...(await running.service.joinedDeploymentIds())]).toEqual([target.deploymentId]);

      const ending = running.service.becameMain(target.deploymentId, runnerId);
      await eventually(() => hasStopMessage(child));
      child.emit("exit", 0);
      await ending;
      expect([...(await running.service.joinedDeploymentIds())]).toEqual([]);
      expect(readTestIdentity(`${child.dataDirectory}.main-${runnerId}`)?.runnerId).toBe(runnerId);
      // Nothing finds that identity again and calls this Mac a device of its own Opensteer.
      const memberships = async () => {
        await running.service.accountSignOutPreview();
        return (await readMemberships(path.join(directory, "runner", "desktop-runner.json")))
          .runners;
      };
      expect(await memberships()).toEqual({});

      // Nor after it moved away and came back a second time.
      const moved = path.join(directory, "moved");
      await cp(`${child.dataDirectory}.main-${runnerId}`, moved, { recursive: true });
      await running.service.continueAsDevice({
        deploymentId: target.deploymentId,
        identityDirectory: moved,
        runnerName: "Studio Mac",
      });
      await eventually(() => running.children.length === 2);
      const again = childAt(running.children, 1);
      connect(again);
      const endingAgain = running.service.becameMain(target.deploymentId, runnerId);
      await eventually(() => hasStopMessage(again));
      again.emit("exit", 0);
      await endingAgain;
      expect(await memberships()).toEqual({});
    } finally {
      const stopped = running.service.shutdown();
      running.children.forEach((child) => child.kill());
      await stopped;
      running.service.dispose();
    }
  });

  it("follows the account's Opensteer to its new Host, and keeps one added by address pinned", async () => {
    const pinned = mutableTargetAuthority();
    const before = pinned.add("https://old.opensteer.test");
    const moved = mutableTargetAuthority().add("https://new.opensteer.test");
    const account = {
      kind: "account",
      issuer: "https://accounts.opensteer.test",
      subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
    } as const satisfies DeploymentConnectionSource;
    const after = {
      ...moved,
      deploymentId: before.deploymentId,
      authority: signTestDiscoveryEnvelope(
        { ...moved.authority.document, deploymentId: before.deploymentId },
        testHostAuthorityKeys(),
      ),
    };
    const membership = { hostAuthority: before.authority, provenance: account };
    expect(hostFollows(membership, { ...before, source: account })).toBe(true);
    expect(hostFollows(membership, { ...after, source: account })).toBe(true);
    expect(
      hostFollows(membership, {
        ...after,
        source: {
          ...account,
          subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
        },
      }),
    ).toBe(false);
    expect(
      hostFollows(
        { hostAuthority: before.authority, provenance: { kind: "manual" } },
        { ...after, source: { kind: "manual" } },
      ),
    ).toBe(false);
    expect(hostFollows(membership, { ...moved, source: account })).toBe(false);
  });

  it("records at startup a session the Host already bound, without a window and without binding again", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://restart-bound.opensteer.test");
    const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    await mkdir(identityDirectory, { recursive: true });
    writeTestIdentity(identityDirectory, true);
    const sessionId = createId("authSession");
    const runnerId = readTestIdentity(identityDirectory)!.runnerId;
    const running = fixture(config, targets, undefined, undefined, {
      currentSession: async () => ({
        id: sessionId,
        deviceId: runnerId,
        expiresAt: "2099-01-01T00:00:00.000Z",
        absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
      }),
    });
    const restoring = running.service.startIfEnabled();
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await restoring;
    expect(running.host.binds).toEqual([]);
    expect(
      (await readMemberships(path.join(directory, "runner", "desktop-runner.json"))).runners[
        target.deploymentId
      ]?.boundSession?.id,
    ).toBe(sessionId);
    const ending = running.service.sessionLost(target.deploymentId);
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await ending;
    await expect(running.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow(
      "confirm",
    );
    await eventually(() => running.children.length === 2);
    const reconnecting = childAt(running.children, 1);
    reconnecting.emit("message", { type: "runner.worker.revoked" });
    await eventually(() => hasStopMessage(reconnecting));
    reconnecting.emit("exit", 0);
    await eventually(
      async () =>
        (await running.service.status(target.deploymentId)).membership?.state === "removed",
    );
    await expect(running.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow(
      "Add it again",
    );
    await running.service.shutdown();
    running.service.dispose();
  });

  it.each(["removed", "expired"] as const)(
    "resumes renderer authorization using main's real predicate: %s",
    async (state) => {
      const { resumeDeviceSignIn } =
        await import("../../../web/src/components/devices/device-setup.js");
      const directory = await temporaryDirectory();
      const config = await configuration(directory);
      const targets = mutableTargetAuthority();
      const target = targets.add("https://resume-auth.opensteer.test");
      const running = fixture(config, targets);
      const input = {
        deploymentId: target.deploymentId,
        runnerName: "Prepared Mac",
      };
      const original = await running.service.prepareDeviceSetup(input);
      if (state === "removed") await running.service.markRemoved(target.deploymentId);
      else {
        const file = path.join(directory, "runner", "desktop-runner.json");
        const preference = await readMemberships(file);
        await writeMemberships(file, {
          ...preference,
          runners: {
            ...preference.runners,
            [target.deploymentId]: {
              ...preference.runners[target.deploymentId]!,
              needsSignIn: true,
            },
          },
        });
      }
      await expect(running.service.assertSessionAllowed(target.deploymentId)).rejects.toThrow();
      let selected = false;
      await resumeDeviceSignIn(
        {
          setUpDevice: (request) => running.service.setUpDevice(request),
          select: async ({ deploymentId }) => {
            await running.service.assertSessionAllowed(deploymentId);
            selected = true;
          },
        },
        target.deploymentId,
      );
      expect(selected).toBe(true);
      const next = await running.service.prepareDeviceSetup(input);
      expect(next.runnerId === original.runnerId).toBe(state === "expired");
      expect(next.publicKeyPem === original.publicKeyPem).toBe(state === "expired");
      await running.service.shutdown();
      running.service.dispose();
    },
  );

  it.each(["hand-off", "active-write"] as const)(
    "owns prepared Account setup when sign-out wins before %s",
    async (boundary) => {
      const directory = await temporaryDirectory();
      const config = await configuration(directory);
      const targets = mutableTargetAuthority();
      const target = targets.add("https://prepared.opensteer.test");
      const source = {
        kind: "account" as const,
        issuer: "https://accounts.opensteer.test",
        subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
      };
      targets.source(target.deploymentId, source);
      const gate = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      let hold = false;
      const authority = {
        ...targets,
        resolve: async (id: DeploymentId) => {
          if (hold) {
            reached.resolve();
            await withTimeout(gate.promise, 1500, {
              timeoutError: () => new Error("active write barrier was not released"),
            });
          }
          return targets.resolve(id);
        },
      };
      const delivered = vi.fn<typeof fetch>(async () => Response.json({ outcome: "removed" }));
      const running = fixture(config, authority, undefined, undefined, { leaveFetch: delivered });
      const prepared = await running.service.prepareDeviceSetup({
        deploymentId: target.deploymentId,
        runnerName: "Prepared Mac",
      });
      expect(Object.keys(prepared).sort()).toEqual(["publicKeyPem", "runnerId"]);
      const file = path.join(directory, "runner", "desktop-runner.json");
      expect((await readMemberships(file)).runners[target.deploymentId]).toMatchObject({
        state: "active",
        runnerId: prepared.runnerId,
        provenance: source,
        prepared: true,
      });
      const mint = {
        type: "runner.enrollment.createLocal" as const,
        allowedModules: ["shell" as const],
        name: "Prepared Mac",
        idempotencyKey: "self",
        preparedIdentity: prepared,
      };
      const receipt = {
        type: mint.type,
        token: "p".repeat(64),
        enrollmentId: "own-attempt",
        expiresAt: "2099-01-01T00:00:00.000Z",
      };
      await running.service.observeHostCommand(target.deploymentId, mint, receipt);
      expect(
        (await readMemberships(file)).runners[target.deploymentId]?.pendingEnrollment?.id,
      ).toBe("own-attempt");
      const preview = await running.service.accountSignOutPreview();
      expect(preview).toEqual([{ deploymentId: target.deploymentId, name: "an Opensteer" }]);
      let starting: Promise<unknown> | undefined;
      if (boundary === "active-write") {
        hold = true;
        starting = running.service
          .start({ ...startInput(target.deploymentId), enrollmentToken: receipt.token })
          .catch((error: unknown) => error);
        await withTimeout(reached.promise, 1500, {
          timeoutError: () => new Error("setup never reached active write barrier"),
        });
        hold = false;
      }
      await running.service.leaveAccountMemberships();
      gate.resolve();
      if (starting) expect(await starting).toBeInstanceOf(Error);
      else
        await expect(
          running.service.setUpDevice({
            ...startInput(target.deploymentId),
            enrollmentToken: receipt.token,
          }),
        ).rejects.toThrow();
      expect(running.fork).not.toHaveBeenCalled();
      expect(delivered).toHaveBeenCalledOnce();
      expect(JSON.parse(String(delivered.mock.calls[0]?.[1]?.body)).runnerId).toBe(
        prepared.runnerId,
      );
      expect((await readMemberships(file)).runners[target.deploymentId]?.state).toBe("removed");
      await running.service.shutdown();
      running.service.dispose();
    },
  );

  it("waits for in-flight prepared issuance before Account sign-out owns its signed leave", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://issuance-race.opensteer.test");
    const source = {
      kind: "account" as const,
      issuer: "https://accounts.opensteer.test",
      subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
    };
    targets.source(target.deploymentId, source);
    let accountActive = true;
    const delivered = vi.fn<typeof fetch>(async () => Response.json({ outcome: "removed" }));
    const running = fixture(config, targets, undefined, undefined, {
      leaveFetch: delivered,
      assertAccountSource: () => {
        if (!accountActive) throw new Error("Account signed out");
      },
    });
    const input = {
      deploymentId: target.deploymentId,
      runnerName: "Prepared Mac",
    };
    const prepared = await running.service.prepareDeviceSetup(input);
    const command = {
      type: "runner.enrollment.createLocal" as const,
      name: input.runnerName,
      allowedModules: ["shell" as const],
      idempotencyKey: "in-flight",
      preparedIdentity: prepared,
    };
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const issuance = running.service.withPreparedEnrollment(
      target.deploymentId,
      command,
      async () => {
        reached.resolve();
        await withTimeout(gate.promise, 1500, {
          timeoutError: () => new Error("issuance hand-off barrier was not released"),
        });
        await running.service.observeHostCommand(target.deploymentId, command, {
          type: command.type,
          token: "i".repeat(64),
          enrollmentId: "in-flight",
          expiresAt: "2099-01-01T00:00:00.000Z",
        });
      },
    );
    await withTimeout(reached.promise, 1500, {
      timeoutError: () => new Error("prepared enrollment issuance never began"),
    });
    accountActive = false;
    const signOut = running.service.leaveAccountMemberships();
    expect(delivered).not.toHaveBeenCalled();
    await expect(running.service.prepareDeviceSetup(input)).rejects.toThrow("Account signed out");
    gate.resolve();
    await issuance;
    await signOut;
    expect(delivered).toHaveBeenCalledOnce();
    expect((await running.service.status(target.deploymentId)).membership?.state).toBe("removed");
    await expect(
      running.service.withPreparedEnrollment(target.deploymentId, command, async () => undefined),
    ).rejects.toThrow("cancelled");
    expect(running.fork).not.toHaveBeenCalled();
    await running.service.shutdown();
    running.service.dispose();
  });

  it.each([false, true])(
    "recovers a prepared attempt after restart before redemption, expired %s",
    async (expired) => {
      const directory = await temporaryDirectory();
      const config = await configuration(directory);
      const targets = mutableTargetAuthority();
      const target = targets.add("https://resume-setup.opensteer.test");
      const first = fixture(config, targets);
      const input = {
        deploymentId: target.deploymentId,
        runnerName: "Prepared Mac",
      };
      const prepared = await first.service.prepareDeviceSetup(input);
      await first.service.observeHostCommand(
        target.deploymentId,
        {
          type: "runner.enrollment.createLocal",
          name: input.runnerName,
          allowedModules: ["shell"],
          idempotencyKey: "pre-crash",
          preparedIdentity: prepared,
        },
        {
          type: "runner.enrollment.createLocal",
          token: "p".repeat(64),
          enrollmentId: "pre-crash",
          expiresAt: expired ? "2000-01-01T00:00:00.000Z" : "2099-01-01T00:00:00.000Z",
        },
      );
      await first.service.shutdown();
      first.service.dispose();
      const restarted = fixture(config, targets);
      await restarted.service.startIfEnabled();
      expect(restarted.fork).not.toHaveBeenCalled();
      expect((await restarted.service.status(target.deploymentId)).membership).toMatchObject({
        state: "active",
        enrolled: false,
      });
      expect(await restarted.service.prepareDeviceSetup(input)).toEqual(prepared);
      const receipt = {
        type: "runner.enrollment.createLocal" as const,
        token: "n".repeat(64),
        enrollmentId: "replacement",
        expiresAt: "2099-01-01T00:00:00.000Z",
      };
      await restarted.service.observeHostCommand(
        target.deploymentId,
        {
          type: receipt.type,
          name: input.runnerName,
          allowedModules: ["shell"],
          idempotencyKey: "replacement",
          preparedIdentity: prepared,
        },
        receipt,
      );
      const joining = restarted.service.start({ ...input, enrollmentToken: receipt.token });
      await eventually(() => restarted.children.length === 1);
      connect(childAt(restarted.children, 0));
      expect((await joining).membership).toMatchObject({
        runnerId: prepared.runnerId,
        enrolled: true,
      });
      const stopped = restarted.service.shutdown();
      restarted.children.forEach((child) => child.kill());
      await stopped;
      restarted.service.dispose();
    },
  );

  it("honors a legacy profile-erasure marker instead of healing its orphaned key", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://old-removal.opensteer.test");
    const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    await mkdir(identityDirectory, { recursive: true });
    writeTestIdentity(identityDirectory, true);
    const markers = path.join(directory, "session", "browser-profile-removals");
    await mkdir(markers, { recursive: true });
    await writeFile(path.join(markers, `${target.deploymentId}.json`), '{"version":1}\n', {
      mode: 0o600,
    });
    const running = fixture(config, targets);
    await running.service.startIfEnabled();
    expect(running.fork).not.toHaveBeenCalled();
    expect((await running.service.status(target.deploymentId)).membership?.state).toBe("removed");
    expect(existsSync(identityPath(identityDirectory))).toBe(false);
  });

  it("abandons a binding whose session read finishes after removal, before signing", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://late-bind.opensteer.test");
    const gate = Promise.withResolvers<void>();
    const begun = Promise.withResolvers<void>();
    const running = fixture(config, targets, undefined, undefined, {
      currentSession: async () => {
        begun.resolve();
        await gate.promise;
        return {
          id: createId("authSession"),
          deviceId: null,
          expiresAt: "2099-01-01T00:00:00.000Z",
          absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
        };
      },
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const binding = running.service.bindDeviceSession(target.deploymentId);
    const deadline = setTimeout(
      () => begun.reject(new Error("Session verification did not start")),
      1000,
    );
    try {
      await begun.promise;
    } finally {
      clearTimeout(deadline);
    }
    const removing = running.service.markRemoved(target.deploymentId);
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await removing;
    gate.resolve();
    await expect(binding).rejects.toThrow("left before session binding");
    expect(running.host.binds).toEqual([]);
  });

  it("never binds a sign-in another device holds, and shares one attempt between overlapping callers", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://bind-once.opensteer.test");
    let elsewhere: string | null = createId("runner");
    const session = {
      id: createId("authSession"),
      expiresAt: "2099-01-01T00:00:00.000Z",
      absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
    };
    const running = fixture(config, targets, undefined, undefined, {
      currentSession: async () => ({ ...session, deviceId: elsewhere }),
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    connect(childAt(running.children, 0));
    await start;
    await expect(running.service.bindDeviceSession(target.deploymentId)).rejects.toThrow(
      "another device",
    );
    expect(running.host.binds).toEqual([]);
    elsewhere = null;
    const readsBefore = running.host.reads.sessions;
    const outcomes = await Promise.all([
      running.service.bindDeviceSession(target.deploymentId),
      running.service.bindDeviceSession(target.deploymentId),
    ]);
    expect(outcomes).toEqual(["bound", "bound"]);
    expect(running.host.reads.sessions - readsBefore).toBe(1);
    expect(running.host.binds).toHaveLength(1);
    const stopped = running.service.shutdown();
    running.children.forEach((child) => child.kill());
    await stopped;
    running.service.dispose();
  });

  it("never reports a bind whose reply outlived this membership, nor lets a new setup join it", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const targets = mutableTargetAuthority();
    const target = targets.add("https://slow-bind.opensteer.test");
    const reply = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<void>();
    const running = fixture(config, targets, undefined, undefined, {
      bindReply: async () => {
        committed.resolve();
        await reply.promise;
      },
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const stale = running.service.bindDeviceSession(target.deploymentId);
    const settled = stale.then(
      () => "bound",
      (error: unknown) => error,
    );
    await withTimeout(committed.promise, 1000, {
      timeoutError: () => new Error("The bind never reached the Host"),
    });
    const removing = running.service.markRemoved(target.deploymentId);
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await removing;
    await running.service.setUpDevice({
      deploymentId: target.deploymentId,
      runnerName: "Again",
    });
    const fresh = running.service.bindDeviceSession(target.deploymentId);
    expect(fresh).not.toBe(stale);
    await expect(fresh).rejects.toThrow("devices right now");
    reply.resolve();
    expect(await settled).toBeInstanceOf(Error);
    expect(
      (await readMemberships(path.join(directory, "runner", "desktop-runner.json"))).runners[
        target.deploymentId
      ]?.boundSession,
    ).toBeNull();
    await running.service.shutdown();
    running.service.dispose();
  });

  it("runs two enabled Deployments at once and restores both after relaunch", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const first = targets.add("https://first.opensteer.test");
    const second = targets.add("https://second.opensteer.test");
    const firstRun = fixture(await configuration(directory), targets);

    const firstStart = firstRun.service.start(startInput(first.deploymentId, "Office Mac"));
    const secondStart = firstRun.service.start(startInput(second.deploymentId, "Office Mac"));
    await eventually(() => firstRun.children.length === 2);
    connect(childAt(firstRun.children, 0));
    connect(childAt(firstRun.children, 1));
    await Promise.all([firstStart, secondStart]);

    expect(firstRun.fork).toHaveBeenCalledTimes(2);
    await expect(firstRun.service.status(first.deploymentId)).resolves.toMatchObject({
      runner: { state: "running" },
    });
    await expect(firstRun.service.status(second.deploymentId)).resolves.toMatchObject({
      runner: { state: "running" },
    });
    const preference = JSON.parse(
      await readFile(path.join(directory, "runner", "desktop-runner.json"), "utf8"),
    ) as unknown;
    expect(preference).toMatchObject({
      runners: {
        [first.deploymentId]: { state: "active", runnerName: "Office Mac" },
        [second.deploymentId]: { state: "active", runnerName: "Office Mac" },
      },
      version: 6,
    });

    const stopping = firstRun.service.shutdown();
    await eventually(() => firstRun.children.every((child) => hasStopMessage(child)));
    firstRun.children.forEach((child) => child.emit("exit", 0));
    await stopping;
    firstRun.service.dispose();

    const relaunched = fixture(await configuration(directory), targets);
    const restoring = relaunched.service.startIfEnabled();
    await eventually(() => relaunched.children.length === 2);
    expect(relaunched.children.map(hostUrl).sort()).toEqual([
      "https://first.opensteer.test/",
      "https://second.opensteer.test/",
    ]);
    expect(
      relaunched.children.every(
        (child) => postedSecrets(child).OPENSTEER_RUNNER_ENROLLMENT_TOKEN === undefined,
      ),
    ).toBe(true);
    relaunched.children.forEach((child) => connect(child));
    await restoring;
  });

  it.each(["on time", "missing", "too late"])(
    "restarts a Device in the saved mode with shutdown evidence %s",
    async (receipt) => {
      const targets = mutableTargetAuthority();
      const target = targets.add("https://first.opensteer.test");
      let stoppedSince: string | null = null;
      const running = fixture(
        await configuration(await temporaryDirectory()),
        targets,
        undefined,
        undefined,
        {
          agentsStoppedSince: () => stoppedSince,
          stubborn: true,
        },
      );
      const starting = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const first = childAt(running.children, 0);
      // Local-stop mode travels over typed IPC, never as an empty env var Chromium would strip.
      expect(first.environment).not.toHaveProperty("OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE");
      expect(
        RunnerWorkerSecretsMessageSchema.parse(first.messages[0]).agentsStoppedSince,
      ).toBeNull();
      connect(first);
      await starting;

      stoppedSince = "2026-11-20T09:00:00.000Z";
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const transition = running.service.restartForAgentMode();
      const checked =
        receipt === "on time"
          ? expect(transition).resolves.toBeUndefined()
          : expect(transition).rejects.toThrow("Couldn't confirm that one device connection");
      expect(hasStopMessage(first)).toBe(true);
      if (receipt !== "missing") {
        // The helper and containment can take longer than a normal app shutdown.
        await vi.advanceTimersByTimeAsync(runnerShutdownProofTimeoutMs - 1);
        expect(first.kills).toBe(0);
        if (receipt === "too late") {
          await vi.advanceTimersByTimeAsync(1);
          expect(first.kills).toBe(1);
        }
        first.emit("message", {
          type: "runner.worker.stopped",
          proof: { bootId: "rbt_previous", termination: "proven", processIdentities: [] },
        });
      }
      vi.useRealTimers();
      first.emit("exit", 0);
      await eventually(() => running.children.length === 2);
      const replacement = childAt(running.children, 1);
      expect(replacement.environment).not.toHaveProperty("OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE");
      expect(
        RunnerWorkerSecretsMessageSchema.parse(replacement.messages[0]).agentsStoppedSince,
      ).toBe(stoppedSince);
      replacement.emit("message", {
        type: "runner.worker.ready",
        control: {
          port: 32123,
          token: "390e4dab-300a-4cce-8703-6db1f627463c",
          earlierBootsContained: true,
        },
      });
      connect(replacement);
      await checked;
    },
  );

  it.each(["finishes", "never finishes"])(
    "waits longer for a Runner that says it is renewing a sign-in, but not forever: it %s",
    async (outcome) => {
      const targets = mutableTargetAuthority();
      const target = targets.add("https://renewing.opensteer.test");
      const onFinishingSignIn = vi.fn();
      const running = fixture(
        await configuration(await temporaryDirectory()),
        targets,
        undefined,
        undefined,
        {
          onFinishingSignIn,
          stopTimeouts: { finishingSignInMs: 300, forcedMs: 2_000, gracefulMs: 20 },
          stubborn: true,
        },
      );
      const starting = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      connect(child);
      await starting;
      // From a worker nobody stops it means nothing.
      child.emit("message", { type: "runner.worker.finishing-sign-in" });
      expect(onFinishingSignIn).not.toHaveBeenCalled();

      const began = performance.now();
      const stopping = running.service.shutdown();
      await eventually(() => hasStopMessage(child));
      child.emit("message", { type: "runner.worker.finishing-sign-in" });
      expect(onFinishingSignIn).toHaveBeenCalledExactlyOnceWith(300);
      if (outcome === "finishes") {
        await vi.waitUntil(() => performance.now() - began > 150);
        expect(child.kills).toBe(0);
      } else {
        await eventually(() => child.kills === 1);
        expect(performance.now() - began).toBeGreaterThan(290);
      }
      child.emit("exit", 0);
      await stopping;
    },
  );

  it.each(["deadline", "shutdown"])(
    "releases reconciliation on %s during stalled Device cleanup",
    async (outcome) => {
      const targets = mutableTargetAuthority();
      const target = targets.add("https://first.opensteer.test");
      const other = targets.add("https://second.opensteer.test");
      const settled = Promise.withResolvers<boolean>();
      const bridge = fakeComputerUse();
      const computerUse = {
        startForSlot: vi.fn(async (id: string) => {
          if (id === target.deploymentId && bridge.startForSlot.mock.calls.length)
            await settled.promise;
          return bridge.startForSlot();
        }),
        stopForSlot: bridge.stopForSlot,
        workerDisconnected: vi.fn(() => ({
          settled: settled.promise,
          withinGrace: Promise.resolve(false),
        })),
      };
      const running = fixture(
        await configuration(await temporaryDirectory()),
        targets,
        () => 60_000,
        undefined,
        {
          computerUse,
          stopTimeouts: { workerCleanupMs: outcome === "deadline" ? 150 : 60_000 },
        },
      );
      try {
        const start = running.service.start(startInput(target.deploymentId));
        await eventually(() => running.children.length === 1);
        const first = childAt(running.children, 0);
        connect(first);
        await start;
        first.emit("exit", 1);
        await eventually(() => computerUse.workerDisconnected.mock.calls.length === 1);
        const reconciliation = running.service.reconcile();
        await eventually(
          async () =>
            (await running.service.status(target.deploymentId)).runner.state === "starting",
        );
        if (outcome === "shutdown") {
          const shutdown = expect(running.service.shutdown()).rejects.toThrow("Couldn't confirm");
          await withTimeout(Promise.all([reconciliation, shutdown]), 1000, {
            timeoutError: () => new Error("Stalled cleanup held the Device reconciliation queue"),
          });
          settled.resolve(true);
          await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
          expect(running.children).toHaveLength(1);
          expect(computerUse.startForSlot).toHaveBeenCalledOnce();
          return;
        }
        // A start on a second Home queues behind this reconciliation.
        const otherStart = running.service.start(startInput(other.deploymentId));
        await eventually(() => running.children.length === 2);
        connect(childAt(running.children, 1));
        await otherStart;
        await reconciliation;
        expect(computerUse.startForSlot.mock.calls.map(([id]) => id)).toEqual([
          target.deploymentId,
          other.deploymentId,
        ]);
        expect((await running.service.status(target.deploymentId)).runner).toMatchObject({
          state: "failed",
          detail: expect.stringContaining("Computer use is still closing"),
        });
        settled.resolve(true);
        await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
        expect(running.children).toHaveLength(2);
        const retry = running.service.reconcile();
        await eventually(() => running.children.length === 3);
        connect(childAt(running.children, 2));
        await retry;
        expect((await running.service.status(target.deploymentId)).runner.state).toBe("running");
        expect((await running.service.status(other.deploymentId)).runner.state).toBe("running");
      } finally {
        running.service.dispose();
        settled.resolve(true);
      }
    },
  );

  it("waits for exact computer-use cleanup and clears a bounded false result for the same stop", async () => {
    const targets = mutableTargetAuthority();
    const target = targets.add("https://computer-use-drain.opensteer.test");
    let stoppedSince: string | null = null;
    const withinGrace = Promise.withResolvers<boolean>();
    const settled = Promise.withResolvers<boolean>();
    let starts = 0;
    const handle = {
      token: "c".repeat(43),
      url: new URL("ws://127.0.0.1:7788/v1/computer-use"),
    };
    const computerUse = {
      startForSlot: vi.fn(async () => {
        if (starts++ > 0 && !(await settled.promise)) throw new Error("cleanup failed");
        return handle;
      }),
      stopForSlot: vi.fn(async () => undefined),
      workerDisconnected: vi.fn(() => ({
        settled: settled.promise,
        withinGrace: withinGrace.promise,
      })),
    };
    const running = fixture(
      await configuration(await temporaryDirectory()),
      targets,
      undefined,
      undefined,
      { agentsStoppedSince: () => stoppedSince, computerUse },
    );
    const starting = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const first = childAt(running.children, 0);
    connect(first);
    await starting;

    stoppedSince = "2026-12-12T00:00:00.000Z";
    const transition = running.service.restartForAgentMode();
    await eventually(() => hasStopMessage(first));
    first.emit("message", {
      type: "runner.worker.stopped",
      proof: {
        bootId: "rbt_computer-use-drain",
        processIdentities: [],
        termination: "proven",
        unconfirmedScopes: [],
      },
    });
    withinGrace.resolve(false);
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "starting",
    );
    expect(computerUse.startForSlot).toHaveBeenCalledOnce();
    expect(running.children).toHaveLength(1);

    settled.resolve(true);
    await eventually(() => running.children.length === 2);
    const replacement = childAt(running.children, 1);
    replacement.emit("message", {
      type: "runner.worker.ready",
      control: {
        port: 32123,
        token: crypto.randomUUID(),
        earlierBootsContained: true,
      },
    });
    connect(replacement);
    await expect(transition).resolves.toBeUndefined();
    expect(computerUse.workerDisconnected).toHaveBeenCalledTimes(1);
  });

  it("reports an uncontained earlier boot from the first restored stopped worker", async () => {
    const targets = mutableTargetAuthority();
    const target = targets.add("https://first.opensteer.test");
    const mode = "2026-11-20T09:00:00.000Z";
    const onUncontainedBoot = vi.fn();
    const running = fixture(
      await configuration(await temporaryDirectory()),
      targets,
      undefined,
      undefined,
      {
        agentsStoppedSince: () => mode,
        onUncontainedBoot,
      },
    );
    const starting = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const first = childAt(running.children, 0);
    first.emit("message", {
      type: "runner.worker.ready",
      control: { port: 32123, token: crypto.randomUUID(), earlierBootsContained: false },
    });
    connect(first);
    await starting;
    expect(onUncontainedBoot).toHaveBeenCalledExactlyOnceWith(mode);
    running.service.dispose();
  });

  it("includes a crashed expected Device in Stop proof even after its worker exited", async () => {
    const targets = mutableTargetAuthority();
    const target = targets.add("https://first.opensteer.test");
    let stoppedSince: string | null = null;
    const running = fixture(
      await configuration(await temporaryDirectory()),
      targets,
      () => 60_000,
      undefined,
      { agentsStoppedSince: () => stoppedSince },
    );
    const starting = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const first = childAt(running.children, 0);
    connect(first);
    await starting;
    first.emit("exit", 1);
    expect(running.children).toHaveLength(1);

    stoppedSince = "2026-11-20T09:00:00.000Z";
    const transition = running.service.restartForAgentMode();
    const checked = expect(transition).rejects.toThrow(
      "Couldn't confirm that one device connection",
    );
    await eventually(() => running.children.length === 2);
    const replacement = childAt(running.children, 1);
    replacement.emit("message", {
      type: "runner.worker.ready",
      control: {
        port: 32123,
        token: "390e4dab-300a-4cce-8703-6db1f627463c",
        earlierBootsContained: true,
      },
    });
    connect(replacement);
    await checked;
    running.service.dispose();
  });

  it("keeps a removed Device busy for updates until computer use closes", async () => {
    const targets = mutableTargetAuthority();
    const target = targets.add("https://first.opensteer.test");
    const settled = Promise.withResolvers<boolean>();
    const running = fixture(
      await configuration(await temporaryDirectory()),
      targets,
      undefined,
      undefined,
      {
        computerUse: {
          ...fakeComputerUse(),
          workerDisconnected: () => ({
            settled: settled.promise,
            withinGrace: Promise.resolve(false),
          }),
        },
      },
    );
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const removing = removeDevice(running.service, target.deploymentId);
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await removing;
    expect(await running.service.holdIdleForUpdate()).toBeNull();

    settled.resolve(true);
    const idle = await running.service.holdIdleForUpdate();
    expect(idle?.current()).toBe(true);
    await idle?.release();
    running.service.dispose();
  });

  it("waits for what ended at another Opensteer when one refuses this version", async () => {
    const targets = mutableTargetAuthority();
    const refusing = targets.add("https://first.opensteer.test");
    const other = targets.add("https://second.opensteer.test");
    const running = fixture(await configuration(await temporaryDirectory()), targets);
    const asked = new Map<string, string | null>();
    // Each Runner has an end its Home has not heard, and no connection now.
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const { pathname, port } = new URL(String(input));
      if (pathname !== "/hold") return new Response(null, { status: 204 });
      const level = new Headers(init?.headers).get("x-opensteer-runner-hold-background");
      asked.set(port, level);
      return new Response(null, { status: level === "refused" ? 204 : 409 });
    });
    try {
      for (const [index, target] of [refusing, other].entries()) {
        const starting = running.service.start(startInput(target.deploymentId));
        await eventually(() => running.children.length === index + 1);
        const child = childAt(running.children, index);
        child.emit("message", {
          type: "runner.worker.ready",
          control: {
            port: 32_123 + index,
            token: crypto.randomUUID(),
            earlierBootsContained: true,
          },
        });
        connect(child);
        await starting;
      }
      expect(await running.service.holdIdleForUpdate("refused", refusing.deploymentId)).toBeNull();
      expect(Object.fromEntries(asked)).toEqual({ "32123": "refused", "32124": "any" });
    } finally {
      fetch.mockRestore();
      running.service.dispose();
    }
  });

  it("invalidates update holds when a new Device starts connecting", async () => {
    const targets = mutableTargetAuthority();
    const first = targets.add("https://first.opensteer.test");
    const second = targets.add("https://second.opensteer.test");
    const running = fixture(await configuration(await temporaryDirectory()), targets);
    const control = { port: 32123, token: crypto.randomUUID(), earlierBootsContained: true };
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    try {
      const starting = running.service.start(startInput(first.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      child.emit("message", { type: "runner.worker.ready", control });
      connect(child);
      await starting;
      const hold = await running.service.holdIdleForUpdate();
      expect(hold?.current()).toBe(true);
      const next = running.service.start(startInput(second.deploymentId));
      expect(hold?.current()).toBe(false);
      await hold?.release();
      await eventually(() => running.children.length === 2);
      connect(childAt(running.children, 1));
      await next;
    } finally {
      fetch.mockRestore();
      running.service.dispose();
    }
  });

  it("does not disturb either Runner when only the viewed Deployment changes", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const first = targets.add("https://first.opensteer.test");
    const second = targets.add("https://second.opensteer.test");
    const running = fixture(await configuration(directory), targets);
    const starts = [
      running.service.start(startInput(first.deploymentId)),
      running.service.start(startInput(second.deploymentId)),
    ];
    await eventually(() => running.children.length === 2);
    running.children.forEach((child) => connect(child));
    await Promise.all(starts);

    targets.notify();
    await running.service.reconcile();
    await expect(
      readFile(path.join(directory, "runner", "desktop-runner.json"), "utf8").then(JSON.parse),
    ).resolves.toMatchObject({
      runners: {
        [first.deploymentId]: { state: "active" },
        [second.deploymentId]: { state: "active" },
      },
    });

    expect(running.children.every((child) => !hasStopMessage(child))).toBe(true);
    await expect(running.service.status(first.deploymentId)).resolves.toMatchObject({
      deploymentId: first.deploymentId,
      runner: { state: "running" },
      schemaVersion: 5,
    });
    await expect(running.service.status(second.deploymentId)).resolves.toMatchObject({
      deploymentId: second.deploymentId,
      runner: { state: "running" },
    });
  });

  it("restarts only the Runner whose resolved route key changes", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const first = targets.add("https://first.opensteer.test");
    const second = targets.add("https://second.opensteer.test");
    const running = fixture(await configuration(directory), targets);
    const starts = [
      running.service.start(startInput(first.deploymentId)),
      running.service.start(startInput(second.deploymentId)),
    ];
    await eventually(() => running.children.length === 2);
    running.children.forEach((child) => connect(child));
    await Promise.all(starts);

    const firstChild = childFor(running.children, first.hostUrl);
    const secondChild = childFor(running.children, second.hostUrl);
    targets.changeRoute(first.deploymentId, "https://first-new.opensteer.test");
    await eventually(() => hasStopMessage(firstChild));
    expect(hasStopMessage(secondChild)).toBe(false);
    firstChild.emit("exit", 0);
    await eventually(() => running.children.length === 3);
    const restarted = childFor(running.children, "https://first-new.opensteer.test");
    connect(restarted);
    await eventually(
      async () => (await running.service.status(first.deploymentId)).runner.state === "running",
    );

    expect(running.fork).toHaveBeenCalledTimes(3);
    expect(hasStopMessage(secondChild)).toBe(false);
    await expect(running.service.status(second.deploymentId)).resolves.toMatchObject({
      runner: { state: "running" },
    });
  });

  it("removing one Deployment stops only its Runner", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const first = targets.add("https://first.opensteer.test");
    const second = targets.add("https://second.opensteer.test");
    const running = fixture(await configuration(directory), targets);
    const starts = [
      running.service.start(startInput(first.deploymentId)),
      running.service.start(startInput(second.deploymentId)),
    ];
    await eventually(() => running.children.length === 2);
    running.children.forEach((child) => connect(child));
    await Promise.all(starts);

    const firstChild = childFor(running.children, first.hostUrl);
    const secondChild = childFor(running.children, second.hostUrl);
    const removing = removeDevice(running.service, first.deploymentId);
    await eventually(() => hasStopMessage(firstChild));
    expect(hasStopMessage(secondChild)).toBe(false);
    firstChild.emit("exit", 0);
    await expect(removing).resolves.toMatchObject({ runner: { state: "disabled" } });

    await expect(
      readFile(path.join(directory, "runner", "desktop-runner.json"), "utf8").then(JSON.parse),
    ).resolves.toMatchObject({
      runners: {
        [first.deploymentId]: { state: "removed", erasePending: false },
        [second.deploymentId]: { state: "active", runnerName: "Studio Mac" },
      },
      version: 6,
    });
    await expect(running.service.status(second.deploymentId)).resolves.toMatchObject({
      runner: { state: "running" },
    });
  });

  it("parks membership when its Deployment leaves the catalog", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://removed.opensteer.test");
    const running = fixture(await configuration(directory), targets);
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    connect(childAt(running.children, 0));
    await start;

    targets.remove(target.deploymentId);
    await eventually(() => hasStopMessage(childAt(running.children, 0)));
    childAt(running.children, 0).emit("exit", 0);
    // Durable intent is dropped before the slot records why, so waiting on the
    // preference alone would read the status mid-reconcile.
    await eventually(async () => {
      const status = await running.service.status(target.deploymentId);
      return status.runner.detail === "Waiting for this Opensteer to be reachable.";
    });

    await expect(running.service.hasEnrolledRunners()).resolves.toBe(true);
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { detail: "Waiting for this Opensteer to be reachable.", state: "disabled" },
    });
  });

  it("starts worker shutdown while its browser is still stopping and waits for both", async () => {
    const targets = mutableTargetAuthority();
    const target = targets.add("https://shutdown.opensteer.test");
    const browser = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    const running = fixture(
      await configuration(await temporaryDirectory()),
      targets,
      undefined,
      async (input) => ({
        bridgeToken: "t".repeat(43),
        signIn: false,
        personFill: false,
        runtimeId: input.runtimeId,
        stop: async () => {
          stopping.resolve();
          await browser.promise;
        },
        url: new URL("http://127.0.0.1:7788/"),
      }),
    );
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;

    let done = false;
    const shutdown = running.service.shutdown().then(() => {
      done = true;
    });
    await stopping.promise;
    const asked = hasStopMessage(child);
    if (asked) child.emit("exit", 0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const endedEarly = done;
    browser.resolve();
    if (!asked) {
      await eventually(() => hasStopMessage(child));
      child.emit("exit", 0);
    }
    await shutdown;
    expect(asked).toBe(true);
    expect(endedEarly).toBe(false);
  });

  it("stops every Runner on app shutdown without clearing durable intent", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const first = targets.add("https://first.opensteer.test");
    const second = targets.add("https://second.opensteer.test");
    const running = fixture(await configuration(directory), targets);
    const starts = [
      running.service.start(startInput(first.deploymentId)),
      running.service.start(startInput(second.deploymentId)),
    ];
    await eventually(() => running.children.length === 2);
    running.children.forEach((child) => connect(child));
    await Promise.all(starts);

    const shutdown = running.service.shutdown();
    await eventually(() => running.children.every((child) => hasStopMessage(child)));
    running.children.forEach((child) => child.emit("exit", 0));
    await shutdown;

    await expect(running.service.hasEnrolledRunners()).resolves.toBe(true);
  });

  it("starts its Runner trusting this computer's certificates and none the app's environment names", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://home.opensteer.test");
    await mkdir(path.join(directory, "runner", "deployments", target.deploymentId), {
      recursive: true,
    });
    writeTestIdentity(path.join(directory, "runner", "deployments", target.deploymentId), true);
    await writeFile(
      path.join(directory, "runner", "desktop-runner.json"),
      `${JSON.stringify({
        runners: { [target.deploymentId]: { enabled: true, runnerName: "Office Mac" } },
        version: 3,
      })}\n`,
      { mode: 0o600 },
    );
    // Whatever the environment this app was started in carries, as if the
    // login-shell allowlist had let it through.
    const leaking = {
      async resolve(): Promise<Readonly<Record<string, string>>> {
        return {
          ...(await testUserEnvironment(directory).resolve()),
          ...untrustedTrustInputs,
        };
      },
    };
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      userEnvironment: leaking,
    });

    const restoring = running.service.startIfEnabled();
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await restoring;

    expect(child.environment.NODE_USE_SYSTEM_CA).toBe("1");
    for (const name of Object.keys(untrustedTrustInputs).filter(
      (name) => name !== "NODE_USE_SYSTEM_CA",
    ))
      expect(child.environment).not.toHaveProperty(name);
    expect(child.environment.HOME).toBe(directory);
  });

  it("keeps a computer added by an earlier release running agents", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://upgraded.opensteer.test");
    await mkdir(path.join(directory, "runner", "deployments", target.deploymentId), {
      recursive: true,
    });
    // The Runner this release inherits is already enrolled; only the file that
    // records the membership is the older shape.
    writeTestIdentity(path.join(directory, "runner", "deployments", target.deploymentId), true);
    await writeFile(
      path.join(directory, "runner", "desktop-runner.json"),
      `${JSON.stringify({
        runners: { [target.deploymentId]: { enabled: true, runnerName: "Office Mac" } },
        version: 3,
      })}\n`,
      { mode: 0o600 },
    );
    const running = fixture(await configuration(directory), targets);

    const restoring = running.service.startIfEnabled();
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await restoring;

    expect(child.environment.OPENSTEER_RUNNER_MODULES).toBe("agents,integrations,shell");
    // The bundle that ships the harness bytes is what names them; an engine
    // the person installs themselves is named by nothing here.
    for (const entry of harnessCatalog) {
      expect(child.environment[harnessExecutableEnvironmentVariable(entry.kind)]).toBe(
        shipsHarnessRuntimeBytes(entry) ? path.join(directory, entry.kind) : undefined,
      );
    }
    expect(child.environment.OPENSTEER_RUNNER_NAME).toBe("Office Mac");
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { state: "running" },
    });
  });

  it("keeps the same capabilities and private inputs when the main computer becomes a device", async () => {
    const directory = await temporaryDirectory();
    const config = await configuration(directory);
    const target = mutableTargetAuthority().add("https://moved.opensteer.test");
    const common = {
      appVersion: "0.1.430-insider",
      baseEnvironment: { HOME: directory },
      browser: {
        bridgeToken: "browser-token",
        personFill: true,
        runtimeId: "local-browser",
        signIn: true,
        stop: vi.fn(),
        url: new URL("http://127.0.0.1:7777"),
      },
      computerUse: { token: "computer-token", url: new URL("http://127.0.0.1:7778") },
      dataDirectory: directory,
      enrollmentToken: "enrollment-token",
      runtime: await testRuntimeRelease(directory)(),
    };
    const main = runnerLaunch({
      ...common,
      kind: "main",
      entrypoints: { nativeFsHelper: config.localExecution.nativeFsHelperBinary, runner: "runner" },
      manifest: {
        environmentId: createId("environment"),
        runnerId: createId("runner"),
        hostPort: 4310,
        name: "This computer",
      },
    });
    const device = runnerLaunch({
      ...common,
      kind: "local",
      config,
      target,
      homeDirectory: directory,
      name: "This computer",
    });
    const expected = { ...main.environment };
    delete expected.OPENSTEER_ENVIRONMENT_ID;
    delete expected.OPENSTEER_RUNNER_ID;
    expect(device.environment).toEqual({
      ...expected,
      OPENSTEER_HOST_URL: new URL(target.hostUrl).toString(),
      OPENSTEER_MODE: config.mode,
      OPENSTEER_RUNNER_KIND: "local",
    });
    expect(device.secretInput).toEqual(main.secretInput);
    for (const token of Object.values(device.secretInput)) {
      expect(Object.values(device.environment)).not.toContain(token);
    }
  });

  it.each([
    { signIn: false, personFill: false },
    { signIn: true, personFill: false },
    { signIn: true, personFill: true },
  ])(
    "carries this computer's browser and its own fill capabilities %o",
    async ({ signIn, personFill }) => {
      const directory = await temporaryDirectory();
      const targets = mutableTargetAuthority();
      const target = targets.add("https://browser.opensteer.test");
      const stop = vi.fn(async () => undefined);
      const running = fixture(
        await configuration(directory),
        targets,
        undefined,
        async (input) => ({
          bridgeToken: "t".repeat(43),
          signIn,
          personFill,
          runtimeId: input.runtimeId,
          stop,
          url: new URL("http://127.0.0.1:7777/"),
        }),
      );

      const start = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      connect(child);
      await start;

      expect(child.environment.OPENSTEER_RUNNER_MODULES).toBe("agents,browser,integrations,shell");
      expect(child.environment.OPENSTEER_BROWSER_BRIDGE_URL).toBe("http://127.0.0.1:7777/");
      expect(child.environment.OPENSTEER_APP_VERSION).toBe("0.1.430-insider");
      expect(child.environment.OPENSTEER_BROWSER_SIGN_IN).toBe(signIn ? "1" : undefined);
      expect(child.environment.OPENSTEER_BROWSER_PERSON_FILL).toBe(personFill ? "1" : undefined);
    },
  );

  it("gives each lent browser its own log inside the slot it belongs to", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const first = targets.add("https://first-log.opensteer.test");
    const second = targets.add("https://second-log.opensteer.test");
    const inputs: Parameters<NonNullable<LocalRunnerServiceDependencies["browser"]>>[0][] = [];
    const running = fixture(await configuration(directory), targets, undefined, async (input) => {
      inputs.push(input);
      return {
        bridgeToken: "t".repeat(43),
        signIn: false,
        personFill: false,
        runtimeId: input.runtimeId,
        stop: async () => undefined,
        url: new URL("http://127.0.0.1:7777/"),
      };
    });

    const starts = [first, second].map(({ deploymentId }) =>
      running.service.start(startInput(deploymentId)),
    );
    await eventually(() => running.children.length === 2);
    running.children.forEach((child) => connect(child));
    await Promise.all(starts);

    expect(inputs.map(({ profileRoot }) => profileRoot).sort()).toEqual(
      [first, second]
        .map(({ deploymentId }) =>
          path.join(directory, "session", "browser-profiles", deploymentId),
        )
        .sort(),
    );
    // Failure mode: every lent browser appends to and rotates the Personal
    // browser's log, so their lines interleave and one rotation moves the
    // file another still writes to. The log belongs to its slot and is
    // removed with it.
    expect(inputs.map(({ logPath }) => logPath).sort()).toEqual(
      [first, second]
        .map(({ deploymentId }) =>
          path.join(directory, "runner", "deployments", deploymentId, "browser.log"),
        )
        .sort(),
    );
  });

  it("starts a device Runner slot with the agents module and an environment-bearing identity", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const personal = targets.add("https://studio.connect.opensteer.test", "personal");
    const browser = vi.fn(async (input: { runtimeId: string }) => ({
      bridgeToken: "t".repeat(43),
      signIn: false,
      personFill: false,
      runtimeId: input.runtimeId,
      stop: async () => {},
      url: new URL("http://127.0.0.1:7788/"),
    }));
    const running = fixture(await configuration(directory), targets, undefined, browser);

    const prepared = await running.service.prepareDeviceSetup({
      deploymentId: personal.deploymentId,
      runnerName: "Studio Mac",
    });
    const preparedIdentity = readTestIdentity(
      path.join(directory, "runner", "deployments", personal.deploymentId),
    );
    expect(preparedIdentity?.runnerId).toBe(prepared.runnerId);
    expect(preparedIdentity?.environmentId).toEqual(expect.stringMatching(/^env_/u));

    const enrollment = startInput(personal.deploymentId, "Studio Mac");
    await running.service.observeHostCommand(
      personal.deploymentId,
      {
        type: "runner.enrollment.createLocal",
        name: "Studio Mac",
        allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
        idempotencyKey: "prepared-agents",
        preparedIdentity: prepared,
      },
      {
        type: "runner.enrollment.createLocal",
        token: enrollment.enrollmentToken,
        enrollmentId: "prepared-agents",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    );

    const start = running.service.start(enrollment);
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await expect(start).resolves.toMatchObject({
      runner: {
        detail: "This Mac is connected.",
        environmentId: preparedIdentity?.environmentId,
        runnerId: preparedIdentity?.runnerId,
        state: "running",
      },
    });

    expect(child.environment.OPENSTEER_RUNNER_MODULES).toBe("agents,browser,integrations,shell");
    expect(child.environment.OPENSTEER_HOST_URL).toBe("https://studio.connect.opensteer.test/");
    expect(child.environment.OPENSTEER_NATIVE_FS_HELPER).toBe(
      path.join(directory, "opensteer-native-fs"),
    );
    expect(child.environment.OPENSTEER_NODE_EXECUTABLE).toBe(path.join(directory, "node"));
    expect(child.environment.OPENSTEER_RUNNER_KIND).toBe("local");
    expect(child.environment.OPENSTEER_AGENT_SKILLS_DIRECTORY).toBe(
      path.join(directory, "agent-skills"),
    );
    expect(child.environment.OPENSTEER_BROWSER_HARNESS).toBe(
      path.join(directory, "browser-harness"),
    );

    running.service.recheckEngines();
    expect(child.messages).toContainEqual({ type: "runner.worker.engines.recheck" });

    const preference = JSON.parse(
      await readFile(path.join(directory, "runner", "desktop-runner.json"), "utf8"),
    ) as { runners: Record<string, Record<string, unknown>>; version: number };
    expect(preference).toMatchObject({
      runners: {
        [personal.deploymentId]: { state: "active", runnerName: "Studio Mac" },
      },
      version: 6,
    });
    expect(preference.runners[personal.deploymentId]).not.toHaveProperty("runAgents");
  });

  it("fails device Runner start when bundled execution assets are missing", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const personal = targets.add("https://missing-assets.opensteer.test", "personal");
    const config = await configuration(directory);
    await rm(path.join(directory, "agent-skills"), { force: true, recursive: true });
    const running = fixture(config, targets);

    await expect(
      running.service.start(startInput(personal.deploymentId, "Studio Mac")),
    ).rejects.toThrow(
      "Bundled agent skills is missing. Repair or reinstall Opensteer to connect this Mac.",
    );
    expect(running.fork).not.toHaveBeenCalled();
  });

  it("upgrades an enrolled device identity without an environmentId while keeping its runnerId and key", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://upgrade-env.opensteer.test", "personal");
    const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    await mkdir(identityDirectory, { mode: 0o700, recursive: true });
    const pair = generateKeyPairSync("ed25519");
    const originalRunnerId = createId("runner");
    const originalPrivateKeyPem = pair.privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString();
    const originalPublicKeyPem = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
    await writeFile(
      identityPath(identityDirectory),
      JSON.stringify({
        createdAt: new Date().toISOString(),
        environmentId: null,
        lastConnectionGeneration: 2,
        privateKeyPem: originalPrivateKeyPem,
        publicKeyPem: originalPublicKeyPem,
        runnerId: originalRunnerId,
        version: 3,
      }),
      { mode: 0o600 },
    );

    const running = fixture(await configuration(directory), targets);
    const starting = running.service.start({
      deploymentId: target.deploymentId,
      runnerName: "Upgraded Mac",
    });
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await starting;

    const upgraded = JSON.parse(await readFile(identityPath(identityDirectory), "utf8")) as {
      environmentId: string | null;
      privateKeyPem: string;
      publicKeyPem: string;
      runnerId: string;
    };
    expect(upgraded.environmentId).toMatch(/^env_/u);
    expect(upgraded.runnerId).toBe(originalRunnerId);
    expect(upgraded.privateKeyPem).toBe(originalPrivateKeyPem);
    expect(upgraded.publicKeyPem).toBe(originalPublicKeyPem);
    expect(child.environment.OPENSTEER_RUNNER_MODULES?.split(",")).toContain("agents");
  });

  it("migrates a v5 membership row carrying runAgents to v6 and starts with agents", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://v5-migrated.opensteer.test", "personal");
    const identityDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    await mkdir(identityDirectory, { recursive: true });
    writeTestIdentity(identityDirectory, true);
    const identity = readTestIdentity(identityDirectory)!;
    const preferencePath = path.join(directory, "runner", "desktop-runner.json");
    await writeFile(
      preferencePath,
      JSON.stringify({
        version: 5,
        runners: {
          [target.deploymentId]: {
            state: "active",
            generation: 2,
            runnerId: identity.runnerId,
            provenance: { kind: "manual" },
            hostAuthority: target.authority,
            lastVerifiedRoute: { origin: target.hostUrl, accessRoute: target.accessRoute },
            runnerName: "Legacy v5 Mac",
            deploymentName: "Home",
            runAgents: false,
            pendingEnrollment: null,
            boundSession: null,
            needsSignIn: false,
            confirmingSession: false,
            prepared: false,
            issuanceStarted: true,
            devicesAvailable: true,
            legacyLeaves: [],
            erasePending: false,
            leaveProof: null,
          },
        },
      }),
      { mode: 0o600 },
    );

    const migrated = await readMemberships(preferencePath);
    expect(migrated.version).toBe(6);
    expect(migrated.runners[target.deploymentId]).toMatchObject({
      state: "active",
      generation: 2,
      runnerId: identity.runnerId,
      runnerName: "Legacy v5 Mac",
    });
    expect(migrated.runners[target.deploymentId]).not.toHaveProperty("runAgents");
    expect(migrated.runners[target.deploymentId]).not.toHaveProperty("devicesAvailable");

    const running = fixture(await configuration(directory), targets);
    const restoring = running.service.startIfEnabled();
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await restoring;

    expect(child.environment.OPENSTEER_RUNNER_MODULES).toBe("agents,integrations,shell");
    expect(child.environment.OPENSTEER_RUNNER_NAME).toBe("Legacy v5 Mac");
    const persisted = JSON.parse(await readFile(preferencePath, "utf8")) as {
      runners: Record<string, Record<string, unknown>>;
      version: number;
    };
    expect(persisted.version).toBe(6);
    expect(persisted.runners[target.deploymentId]).not.toHaveProperty("runAgents");
  });

  it("records membership before the worker exists, so a crash cannot lose it", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://durable.opensteer.test");
    const firstRun = fixture(await configuration(directory), targets);
    const preferencePath = path.join(directory, "runner", "desktop-runner.json");

    const start = firstRun.service.start(startInput(target.deploymentId, "Office Mac"));
    const startOutcome = start.then(
      () => null,
      (error: unknown) => error,
    );
    await eventually(() => firstRun.children.length === 1);
    const child = childAt(firstRun.children, 0);

    // The row is on disk while the worker is still connecting.
    await expect(readFile(preferencePath, "utf8").then(JSON.parse)).resolves.toMatchObject({
      runners: {
        [target.deploymentId]: {
          state: "active",
          runnerId: readTestIdentity(child.dataDirectory)?.runnerId,
          runnerName: "Office Mac",
        },
      },
      version: 6,
    });

    // The Runner finished enrolling; the app died before it heard about it.
    writeTestIdentity(child.dataDirectory, true);
    const stopping = firstRun.service.shutdown();
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await stopping;
    await startOutcome;
    firstRun.service.dispose();

    const relaunched = fixture(await configuration(directory), targets);
    const restoring = relaunched.service.startIfEnabled();
    await eventually(() => relaunched.children.length === 1);
    connect(childAt(relaunched.children, 0));
    await restoring;

    await expect(relaunched.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { enrolled: true, state: "running" },
    });
  });

  it("fails fast when a slot never finished joining, and Remove clears it", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://half-joined.opensteer.test");
    const firstRun = fixture(await configuration(directory), targets, () => 0);

    const start = firstRun.service.start(startInput(target.deploymentId));
    const startOutcome = start.then(
      () => null,
      (error: unknown) => error,
    );
    await eventually(() => firstRun.children.length === 1);
    const child = childAt(firstRun.children, 0);
    // The token was refused: the Runner made an identity and never enrolled.
    child.emit("message", {
      message: "The Host refused this computer.",
      type: "runner.worker.failed",
    });
    await startOutcome;
    firstRun.service.dispose();

    const relaunched = fixture(await configuration(directory), targets, () => 0);
    await relaunched.service.startIfEnabled();

    // The token is never written down, so retrying it is a loop with a dead
    // credential: the slot says so and stops.
    expect(relaunched.fork).not.toHaveBeenCalled();
    await expect(relaunched.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: {
        detail: "This Mac isn’t connected to this Opensteer yet.",
        state: "failed",
      },
    });
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 100));
    expect(relaunched.fork).not.toHaveBeenCalled();

    await expect(removeDevice(relaunched.service, target.deploymentId)).resolves.toMatchObject({
      membership: { state: "removed" },
      runner: { detail: "This Mac was removed from this Opensteer’s devices.", state: "disabled" },
    });
    await expect(relaunched.service.hasEnrolledRunners()).resolves.toBe(false);
    await expect(
      lstat(path.join(directory, "runner", "deployments", target.deploymentId)),
    ).rejects.toThrow();
  });

  it("deletes a removed slot's files only once its worker and browser are gone", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://ordered-removal.opensteer.test");
    const dataDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    const profileRoot = desktopDeploymentPaths(
      directory,
      target.deploymentId,
    ).browserProfilesDirectory;
    await mkdir(profileRoot, { recursive: true });
    await writeFile(path.join(profileRoot, "sign-ins"), "removed");
    const stopped = Promise.withResolvers<void>();
    // Proves the order rather than the pair of facts: the profiles are still
    // on disk while the browser is being told to stop.
    let filesPresentAtBrowserStop: boolean | undefined;
    const stop = vi.fn(async () => {
      filesPresentAtBrowserStop = existsSync(profileRoot);
      await stopped.promise;
    });
    const running = fixture(await configuration(directory), targets, undefined, async (input) => ({
      bridgeToken: "t".repeat(43),
      signIn: false,
      personFill: false,
      runtimeId: input.runtimeId,
      stop,
      url: new URL("http://127.0.0.1:7788/"),
    }));
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;

    const removing = removeDevice(running.service, target.deploymentId);
    await eventually(() => stop.mock.calls.length === 1);
    expect(existsSync(profileRoot)).toBe(true);
    stopped.resolve();
    await eventually(() => hasStopMessage(child));
    // The worker has been asked to stop but has not exited: its identity and
    // host key are still its own.
    await expect(lstat(dataDirectory)).resolves.toBeDefined();
    expect(stop).toHaveBeenCalledOnce();

    child.emit("exit", 0);
    await removing;

    expect(stop).toHaveBeenCalledOnce();
    expect(filesPresentAtBrowserStop).toBe(true);
    await expect(lstat(dataDirectory)).rejects.toThrow();
    expect(existsSync(profileRoot)).toBe(false);
  });

  it("ends a launch in flight when this Mac is removed mid-start", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://mid-start.opensteer.test");
    const dataDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    // A cancelled launch stops its browser without waiting for it, so the
    // slot's record of that shutdown is the only thing keeping the profiles
    // in place until the browser has really let go of them.
    let filesPresentAtBrowserStop: boolean | undefined;
    const running = fixture(await configuration(directory), targets, undefined, async (input) => ({
      bridgeToken: "t".repeat(43),
      signIn: false,
      personFill: false,
      runtimeId: input.runtimeId,
      stop: async () => {
        await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 50));
        filesPresentAtBrowserStop = existsSync(dataDirectory);
      },
      url: new URL("http://127.0.0.1:7799/"),
    }));
    const start = running.service.start(startInput(target.deploymentId));
    const startOutcome = start.then(
      () => null,
      (error: unknown) => error,
    );
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);

    const removing = removeDevice(running.service, target.deploymentId);
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);

    await expect(removing).resolves.toMatchObject({ runner: { state: "disabled" } });
    expect(await startOutcome).toBeInstanceOf(Error);
    expect(filesPresentAtBrowserStop).toBe(true);
    await expect(lstat(dataDirectory)).rejects.toThrow();
    await expect(running.service.hasEnrolledRunners()).resolves.toBe(false);
  });

  it("deletes nothing until a worker that ignores the stop has actually exited", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://stubborn.opensteer.test");
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      stopTimeouts: { forcedMs: 20, gracefulMs: 20, removalMs: 10_000 },
      stubborn: true,
    });
    const start = running.service.start(startInput(target.deploymentId));
    const startOutcome = start.then(
      () => null,
      (error: unknown) => error,
    );
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    const dataDirectory = path.join(directory, "runner", "deployments", target.deploymentId);

    const removing = removeDevice(running.service, target.deploymentId);
    const removalOutcome = removing.then(
      () => "removed",
      (error: unknown) => error,
    );
    // The graceful stop goes unanswered, so the slot kills — and keeps waiting.
    await eventually(() => child.kills > 0);
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 50));
    await expect(lstat(dataDirectory)).resolves.toBeDefined();
    expect(await Promise.race([removalOutcome, Promise.resolve("pending")])).toBe("pending");

    child.emit("exit", 137);
    await expect(removing).resolves.toMatchObject({ runner: { state: "disabled" } });

    await expect(lstat(dataDirectory)).rejects.toThrow();
    expect(await startOutcome).toBeInstanceOf(Error);
    await expect(running.service.hasEnrolledRunners()).resolves.toBe(false);
  });

  it("waits for a connected worker's exit before deleting its identity", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://slow-exit.opensteer.test");
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      stopTimeouts: { forcedMs: 20, gracefulMs: 20, removalMs: 10_000 },
      stubborn: true,
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const dataDirectory = path.join(directory, "runner", "deployments", target.deploymentId);

    // Nothing is in flight but the worker itself: the graceful stop and the
    // kill both go unanswered, and the slot's record of the process is all
    // that stands between its files and a delete.
    const removing = removeDevice(running.service, target.deploymentId);
    const removalOutcome = removing.then(
      () => "removed",
      (error: unknown) => error,
    );
    await eventually(() => child.kills > 0);
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 100));
    await expect(lstat(dataDirectory)).resolves.toBeDefined();
    expect(await Promise.race([removalOutcome, Promise.resolve("pending")])).toBe("pending");

    child.emit("exit", 137);
    await expect(removing).resolves.toMatchObject({ runner: { state: "disabled" } });
    await expect(lstat(dataDirectory)).rejects.toThrow();
  });

  it("refuses to remove a computer whose worker never exits", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://never-exits.opensteer.test");
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      stopTimeouts: { forcedMs: 20, gracefulMs: 20, removalMs: 40 },
      stubborn: true,
    });
    const start = running.service.start(startInput(target.deploymentId));
    void start.catch(() => undefined);
    await eventually(() => running.children.length === 1);
    const dataDirectory = path.join(directory, "runner", "deployments", target.deploymentId);

    await expect(removeDevice(running.service, target.deploymentId)).rejects.toThrow(
      "The Runner on this Mac is still running, so nothing was deleted.",
    );

    // Nothing was deleted, and the computer is still a member until it is.
    await expect(lstat(dataDirectory)).resolves.toBeDefined();
    await expect(running.service.hasEnrolledRunners()).resolves.toBe(false);
  });

  it.each([false, true])(
    "erases a revoked slot after its browser stops (retained: %s)",
    async (retained) => {
      const directory = await temporaryDirectory();
      const targets = mutableTargetAuthority();
      const target = targets.add("https://revoked.opensteer.test");
      const other = targets.add("https://other.opensteer.test");
      const root = desktopDeploymentPaths(directory, target.deploymentId).browserProfilesDirectory;
      const otherRoot = desktopDeploymentPaths(
        directory,
        other.deploymentId,
      ).browserProfilesDirectory;
      await mkdir(root, { recursive: true });
      await mkdir(otherRoot, { recursive: true });
      await writeFile(path.join(root, "sign-ins"), "removed");
      await writeFile(path.join(otherRoot, "sign-ins"), "preserved");
      const canonicalRoot = await realpath(root);
      let stopped = false;
      const erasure = new DesktopBrowserProfileErasure(directory, (releasedRoot) => {
        expect(releasedRoot).toBe(canonicalRoot);
        expect(stopped).toBe(true);
        return retained ? "retained-until-exit" : "released";
      });
      const running = fixture(
        await configuration(directory),
        targets,
        () => 0,
        async (input) => ({
          bridgeToken: "t".repeat(43),
          runtimeId: input.runtimeId,
          signIn: false,
          personFill: false,
          url: new URL("http://127.0.0.1:7788/"),
          stop: async () => {
            await expect(readFile(path.join(root, "sign-ins"), "utf8")).resolves.toBe("removed");
            stopped = true;
          },
        }),
        { profileErasure: erasure },
      );
      const start = running.service.start(startInput(target.deploymentId));
      await eventually(() => running.children.length === 1);
      const child = childAt(running.children, 0);
      connect(child);
      await start;
      const dataDirectory = path.join(directory, "runner", "deployments", target.deploymentId);

      child.emit("message", { type: "runner.worker.revoked" });
      await eventually(() => hasStopMessage(child));
      expect(existsSync(root)).toBe(true);
      child.emit("exit", 0);
      await eventually(
        async () =>
          (await running.service.status(target.deploymentId)).runner.detail ===
          "This Mac was removed from this Opensteer’s devices.",
      );
      await expect(lstat(dataDirectory)).rejects.toThrow();
      await expect(running.service.hasEnrolledRunners()).resolves.toBe(false);
      expect(existsSync(root)).toBe(retained);
      if (retained) {
        await erasure.finishPending();
        expect(existsSync(root)).toBe(true);
        await expect(erasure.prepare(target.deploymentId)).rejects.toThrow("Restart Opensteer");
        // A fresh process has no retained Electron Sessions, even after membership was forgotten.
        await new DesktopBrowserProfileErasure(directory).finishPending();
        expect(existsSync(root)).toBe(false);
      }
      await expect(readFile(path.join(otherRoot, "sign-ins"), "utf8")).resolves.toBe("preserved");
      await running.service.reconcile();
      expect(running.fork).toHaveBeenCalledTimes(1);
    },
  );

  /** Opensteer Passwords as a removal meets it: one vault at a time, each with a name of its own. */
  function fakePasswords(vault = "vault-a") {
    const passwords = {
      erased: [] as string[],
      vault,
      currentVault: vi.fn(async () => passwords.vault),
      eraseVault: vi.fn(async (asked: string) => {
        if (passwords.vault !== asked || asked === "none") return;
        passwords.erased.push(asked);
        passwords.vault = "none";
      }),
    };
    return passwords;
  }

  async function removedMac(
    passwords: ReturnType<typeof fakePasswords>,
    options: Pick<LocalRunnerServiceDependencies, "leaveFetch"> = {},
  ) {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://revoked-passwords.opensteer.test");
    const config = await configuration(directory);
    const running = fixture(config, targets, () => 0, undefined, { ...options, passwords });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const file = path.join(directory, "runner", "desktop-runner.json");
    const row = async () => (await readMemberships(file)).runners[target.deploymentId]!;
    return {
      child,
      remove: async () => {
        child.emit("message", { type: "runner.worker.revoked" });
        await eventually(() => hasStopMessage(child));
        child.emit("exit", 0);
        await eventually(() => passwords.eraseVault.mock.calls.length === 1);
      },
      restart: async (between?: (file: string) => Promise<void>) => {
        await running.service.shutdown();
        running.service.dispose();
        await between?.(file);
        const restarted = fixture(config, targets, () => 0, undefined, { passwords });
        await restarted.service.reconcile().catch(() => undefined);
        return restarted.service;
      },
      row,
      service: running.service,
      target,
    };
  }

  it("erases saved passwords and cards when this Mac is removed, and retries if erasure fails once", async () => {
    const passwords = fakePasswords();
    passwords.eraseVault.mockRejectedValueOnce(new Error("broker busy"));
    const mac = await removedMac(passwords);
    await mac.remove();
    expect(await mac.row()).toMatchObject({ erasePending: true, passwordVault: "vault-a" });

    await eventually(async () => {
      await mac.service.reconcile().catch(() => undefined);
      return passwords.eraseVault.mock.calls.length === 2;
    });
    await eventually(
      async () =>
        (await mac.service.status(mac.target.deploymentId)).runner.detail ===
        "This Mac was removed from this Opensteer’s devices.",
    );
    expect(passwords.erased).toEqual(["vault-a"]);
    // An earlier version can read the file again.
    expect(await mac.row()).toMatchObject({ erasePending: false });
    expect(await mac.row()).not.toHaveProperty("passwordVault");
  });

  it.each(["the answer is lost", "a later step fails"])(
    "never erases passwords saved since, when %s after the erase",
    async (failure) => {
      const passwords = fakePasswords();
      const mac = await removedMac(passwords);
      const slots = path.dirname(mac.child.dataDirectory);
      const erase = passwords.eraseVault.getMockImplementation()!;
      passwords.eraseVault.mockImplementationOnce(async (asked) => {
        await erase(asked);
        if (failure === "the answer is lost") throw new Error("connection lost");
        await chmod(slots, 0o500);
      });
      await mac.remove();
      const service = await mac.restart(async () => {
        await chmod(slots, 0o700);
        expect(passwords.erased).toEqual(["vault-a"]);
        expect((await mac.row()).erasePending).toBe(true);
        // The person sets up again before Opensteer takes the removal up again.
        passwords.vault = "vault-b";
      });
      await eventually(async () => !(await mac.row()).erasePending);
      expect(passwords.eraseVault.mock.calls).toEqual([["vault-a"], ["vault-a"]]);
      expect(passwords.erased).toEqual(["vault-a"]);
      expect(passwords.vault).toBe("vault-b");
      await service.shutdown();
    },
  );

  it("keeps to those passwords when the Home reports the removal too", async () => {
    const passwords = fakePasswords();
    const mac = await removedMac(passwords, {
      leaveFetch: async () => {
        throw new Error("offline");
      },
    });
    const erase = passwords.eraseVault.getMockImplementation()!;
    passwords.eraseVault.mockImplementationOnce(async (asked) => {
      await erase(asked);
      throw new Error("connection lost");
    });
    const leaving = mac.service.leaveDeployment({ deploymentId: mac.target.deploymentId });
    await eventually(() => hasStopMessage(mac.child));
    mac.child.emit("exit", 0);
    await expect(leaving).rejects.toThrow("connection lost");
    expect(await mac.row()).toMatchObject({ state: "leaving", passwordVault: "vault-a" });
    passwords.vault = "vault-b";
    await mac.service.markRemoved(mac.target.deploymentId);
    await eventually(async () => !(await mac.row()).erasePending);
    expect((await mac.row()).state).toBe("removed");
    expect(passwords.erased).toEqual(["vault-a"]);
  });

  const keptPasswords =
    "The passwords saved on it were kept. Delete them in Opensteer Passwords if you no longer want them.";

  it.each(["none", "vault-a"])(
    "keeps the passwords, says so and never asks again when their vault can't be named (%s)",
    async (vault) => {
      const passwords = fakePasswords(vault);
      const mac = await removedMac(passwords, {
        leaveFetch: async () => {
          throw new Error("offline");
        },
      });
      passwords.currentVault.mockRejectedValueOnce(new Error("could not look"));
      const leaving = mac.service.leaveDeployment({ deploymentId: mac.target.deploymentId });
      await eventually(() => hasStopMessage(mac.child));
      mac.child.emit("exit", 0);
      await leaving;
      // The Mac is out all the same, and what happened to the passwords stays on its line.
      expect(await mac.row()).toMatchObject({ state: "leaving", erasePending: false });
      expect((await mac.service.status(mac.target.deploymentId)).runner.detail).toBe(
        `Signed out on this Mac. Removal from the Host is unconfirmed. ${keptPasswords}`,
      );

      passwords.vault = "vault-b";
      const service = await mac.restart();
      await service.reconcile();
      expect(passwords.eraseVault).not.toHaveBeenCalled();
      expect(passwords.vault).toBe("vault-b");
    },
  );

  it("writes down which passwords a removal means together with the removal", async () => {
    const passwords = fakePasswords();
    const mac = await removedMac(passwords);
    const seen: unknown[] = [];
    passwords.currentVault.mockImplementationOnce(async () => {
      seen.push(await mac.row());
      return "vault-a";
    });
    passwords.eraseVault.mockImplementationOnce(async () => {
      seen.push(await mac.row());
      throw new Error("The Mac lost power");
    });
    await mac.remove();
    await eventually(() => seen.length === 2);
    expect(seen).toMatchObject([
      { state: "active", erasePending: false },
      { state: "removed", erasePending: true, passwordVault: "vault-a" },
    ]);
    passwords.vault = "vault-b";
    await mac.restart();
    await eventually(async () => !(await mac.row()).erasePending);
    expect(passwords.erased).toEqual([]);
  });

  it("keeps the passwords and says so when an earlier version left a removal open", async () => {
    const passwords = fakePasswords();
    passwords.eraseVault.mockRejectedValueOnce(new Error("broker busy"));
    const mac = await removedMac(passwords);
    await mac.remove();
    const service = await mac.restart(async (file) => {
      // An earlier version wrote no vault down.
      const saved = JSON.parse(await readFile(file, "utf8"));
      delete saved.runners[mac.target.deploymentId].passwordVault;
      await writeFile(file, JSON.stringify(saved));
    });
    await eventually(async () => !(await mac.row()).erasePending);
    expect(passwords.eraseVault).toHaveBeenCalledOnce();
    expect(passwords.erased).toEqual([]);
    expect(await service.status(mac.target.deploymentId)).toMatchObject({
      membership: { state: "removed", leaveUnconfirmed: false, passwordsKept: true },
      runner: { detail: `This Mac was removed from this Opensteer’s devices. ${keptPasswords}` },
    });
  });

  it("waits for an in-flight profile erasure before shutdown resolves", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://shutdown-erasure.opensteer.test");
    const erasure = new DesktopBrowserProfileErasure(directory);
    const released = Promise.withResolvers<void>();
    const order: string[] = [];
    const erase = erasure.erase.bind(erasure);
    const erasing = vi.spyOn(erasure, "erase").mockImplementation(async (...input) => {
      await released.promise;
      await erase(...input);
      order.push("erased");
    });
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      profileErasure: erasure,
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    child.emit("message", { type: "runner.worker.revoked" });
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await vi.waitFor(() => expect(erasing, "erasure never started").toHaveBeenCalled(), {
      timeout: 1_000,
    });
    const shutting = running.service.shutdown().then(() => order.push("shut down"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    released.resolve();
    await shutting;
    expect(order).toEqual(["erased", "shut down"]);
    running.service.dispose();
  });

  it("removes this Mac when its browser engine cannot stop, and erases its profiles at the next start", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://failed-stop.opensteer.test");
    const root = desktopDeploymentPaths(directory, target.deploymentId).browserProfilesDirectory;
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "sign-ins"), "held");
    const erasure = new DesktopBrowserProfileErasure(directory);
    const running = fixture(
      await configuration(directory),
      targets,
      undefined,
      async (input) => ({
        bridgeToken: "t".repeat(43),
        runtimeId: input.runtimeId,
        signIn: false,
        personFill: false,
        url: new URL("http://127.0.0.1:7788/"),
        stop: async () => {
          throw new Error("engine did not stop");
        },
      }),
      { profileErasure: erasure },
    );
    const starting = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await starting;
    const removing = removeDevice(running.service, target.deploymentId);
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await removing;
    await expect(running.service.hasEnrolledRunners()).resolves.toBe(false);
    // The engine may still hold these files, so this process never deletes them.
    await expect(readFile(path.join(root, "sign-ins"), "utf8")).resolves.toBe("held");
    await expect(erasure.prepare(target.deploymentId)).rejects.toThrow("Restart Opensteer");
    await new DesktopBrowserProfileErasure(directory).finishPending();
    expect(existsSync(root)).toBe(false);
  });

  it("refuses erasure through a replaced profile root", async () => {
    const directory = await temporaryDirectory();
    const outside = await temporaryDirectory();
    const deploymentId = createId("deployment");
    const root = desktopDeploymentPaths(directory, deploymentId).browserProfilesDirectory;
    await mkdir(path.dirname(root), { recursive: true });
    await writeFile(path.join(outside, "sign-ins"), "preserved");
    await symlink(outside, root, process.platform === "win32" ? "junction" : "dir");
    await expect(new DesktopBrowserProfileErasure(directory).erase(deploymentId)).rejects.toThrow(
      "real app-owned storage",
    );
    await expect(readFile(path.join(outside, "sign-ins"), "utf8")).resolves.toBe("preserved");
  });

  it("keeps a disconnected Deployment's browser storage", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://disconnected.opensteer.test");
    const root = desktopDeploymentPaths(directory, target.deploymentId).browserProfilesDirectory;
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "sign-ins"), "preserved");
    const running = fixture(await configuration(directory), targets);
    const starting = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await starting;
    targets.remove(target.deploymentId);
    const reconciling = running.service.reconcile();
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await reconciling;
    await new DesktopBrowserProfileErasure(directory).finishPending();
    await expect(readFile(path.join(root, "sign-ins"), "utf8")).resolves.toBe("preserved");
  });

  it("forgets the slot and its identity when this Mac is removed", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://removal.opensteer.test");
    const running = fixture(await configuration(directory), targets);
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    const dataDirectory = path.join(directory, "runner", "deployments", target.deploymentId);
    await expect(lstat(path.join(dataDirectory, "identity.json"))).resolves.toBeDefined();

    const removing = removeDevice(running.service, target.deploymentId);
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);

    await expect(removing).resolves.toMatchObject({
      runner: {
        detail: "This Mac was removed from this Opensteer’s devices.",
        enrolled: false,
        environmentId: null,
        runnerId: null,
        state: "disabled",
      },
    });
    await expect(lstat(dataDirectory)).rejects.toThrow();
    await expect(running.service.hasEnrolledRunners()).resolves.toBe(false);
    // Nothing restarts it: removal is not a stop.
    await running.service.reconcile();
    expect(running.fork).toHaveBeenCalledTimes(1);
  });

  it("does not restore enrolled intent when a removed start connects late", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://race.opensteer.test");
    const running = fixture(await configuration(directory), targets);

    const start = running.service.start(startInput(target.deploymentId));
    const startOutcome = start.then(
      () => null,
      (error: unknown) => error,
    );
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    const removing = removeDevice(running.service, target.deploymentId);
    await eventually(() => hasStopMessage(child));
    connect(child);

    await expect(removing).resolves.toMatchObject({ runner: { state: "disabled" } });
    await expect(startOutcome).resolves.toMatchObject({
      message: "This Mac was removed before it finished connecting.",
    });
    await expect(running.service.hasEnrolledRunners()).resolves.toBe(false);
  });

  it("posts one notice to each running worker and continues past a worker that has exited", async () => {
    const targets = mutableTargetAuthority();
    const first = targets.add("https://first.opensteer.test");
    const second = targets.add("https://second.opensteer.test");
    const running = fixture(await configuration(await temporaryDirectory()), targets);
    const fork = running.fork.getMockImplementation()!;
    async function start(target: DesktopLocalRunnerTarget) {
      const spawned = Promise.withResolvers<FakeUtilityProcess>();
      running.fork.mockImplementationOnce((...args) => {
        const child = fork(...args);
        spawned.resolve(running.children.at(-1)!);
        return child;
      });
      const started = running.service.start(startInput(target.deploymentId, "Studio Mac"));
      const child = await spawned.promise;
      connect(child);
      await started;
      return child;
    }
    const firstWorker = await start(first);
    const secondWorker = await start(second);
    try {
      expect(running.service.notifySleeping()).toBeUndefined();
      for (const worker of [firstWorker, secondWorker]) {
        expect(
          worker.messages.filter(
            (message) =>
              message &&
              typeof message === "object" &&
              "type" in message &&
              message.type === "runner.worker.power.sleeping",
          ),
        ).toHaveLength(1);
      }

      vi.spyOn(firstWorker, "postMessage").mockImplementationOnce(() => {
        throw new Error("worker exited");
      });
      expect(running.service.notifyAwake()).toBeUndefined();
      expect(secondWorker.messages.at(-1)).toEqual({ type: "runner.worker.power.awake" });
    } finally {
      const shutdown = running.service.shutdown();
      firstWorker.emit("exit", 0);
      secondWorker.emit("exit", 0);
      await shutdown;
    }
  });

  it("shows each Runner's work through an outage", async () => {
    const targets = mutableTargetAuthority();
    const target = targets.add("https://activity.opensteer.test");
    const running = fixture(await configuration(await temporaryDirectory()), targets);
    const start = running.service.start(startInput(target.deploymentId, "Studio Mac"));
    const worker = await vi.waitFor(() => childAt(running.children, 0));
    connect(worker);
    await start;
    const changed = vi.fn();
    running.service.subscribe(changed);
    const run = {
      runId: "run_01JQ5Z8M4C6Y0Q2R3S4T5V6W7X",
      startedAt: "2026-11-20T09:00:00.000Z",
      purpose: "task",
      engine: "Claude Code",
    } as const;
    try {
      worker.emit("message", { runs: [run], type: "runner.worker.activity" });
      await vi.waitFor(() =>
        expect(running.service.localActivity()).toEqual([
          { ...run, deploymentId: target.deploymentId },
        ]),
      );
      expect(changed).toHaveBeenCalled();

      // The Home went out of reach; the Runner keeps working and stays listed.
      worker.emit("message", { type: "runner.worker.reconnecting" });
      await vi.waitFor(() =>
        expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
          runner: { state: "starting" },
        }),
      );
      expect(running.service.localActivity()).toHaveLength(1);

      worker.emit("message", { runs: [], type: "runner.worker.activity" });
      await vi.waitFor(() => expect(running.service.localActivity()).toEqual([]));
      worker.emit("message", { runs: [run], type: "runner.worker.activity" });
      await vi.waitFor(() => expect(running.service.localActivity()).toHaveLength(1));
    } finally {
      const shutdown = running.service.shutdown();
      worker.emit("exit", 0);
      await shutdown;
    }
    expect(running.service.localActivity()).toEqual([]);
  });

  it("follows a running computer through a disconnect and back to running", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://reconnect.opensteer.test");
    const running = fixture(await configuration(directory), targets);
    let notifications = 0;
    running.service.subscribe(() => {
      notifications += 1;
    });

    const start = running.service.start(startInput(target.deploymentId, "Office Mac"));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;

    child.emit("message", { type: "runner.worker.reconnecting" });
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "starting",
    );
    const whileReconnecting = notifications;
    child.emit("message", {
      type: "runner.worker.connected",
      environmentId: "not-an-environment",
      runnerId: "not-a-runner",
    });
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { state: "starting" },
    });

    connect(child);
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "running",
    );

    expect(notifications).toBeGreaterThan(whileReconnecting);
    expect(running.fork).toHaveBeenCalledTimes(1);
  });

  it("keeps a newer disconnect ahead of an unfinished connected status check", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://status-race.opensteer.test");
    const running = fixture(await configuration(directory), targets);
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;
    let release: ((current: boolean) => void) | undefined;
    const checking = new Promise<boolean>((resolvePromise) => {
      release = resolvePromise;
    });
    vi.spyOn(targets, "isCurrent").mockImplementationOnce(() => checking);
    connect(child);
    child.emit("message", { type: "runner.worker.reconnecting" });
    release?.(true);
    await checking;
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { state: "starting" },
    });
    connect(child);
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "running",
    );
  });

  it("marks a computer failed when its worker reports a failure after startup", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://late-failure.opensteer.test");
    const running = fixture(await configuration(directory), targets);

    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;

    child.emit("message", {
      message: "The Host refused this computer.",
      type: "runner.worker.failed",
    });
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "failed",
    );

    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { detail: "The Host refused this computer.", state: "failed" },
    });
  });

  it("brings a crashed worker back while this Mac stays enrolled, and gives up after a bound", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://crash.opensteer.test");
    const running = fixture(await configuration(directory), targets, () => 0);

    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    connect(childAt(running.children, 0));
    await start;

    childAt(running.children, 0).emit("exit", 1);
    await eventually(() => running.children.length === 2);
    connect(childAt(running.children, 1));
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "running",
    );

    childAt(running.children, 0).emit("message", {
      type: "runner.worker.failed",
      message: "Old worker",
    });
    childAt(running.children, 0).emit("exit", 1);
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { state: "running" },
    });

    // Brief connections do not replenish the budget of a crashing worker.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const launched = running.children.length;
      childAt(running.children, launched - 1).emit("exit", 1);
      await eventually(() => running.children.length === launched + 1);
    }
    const exhausted = running.children.length;
    childAt(running.children, exhausted - 1).emit("exit", 1);
    await eventually(async () =>
      (await running.service.status(target.deploymentId)).runner.detail.includes(
        "until Opensteer is restarted",
      ),
    );

    expect(running.children).toHaveLength(exhausted);
    expect(running.fork).toHaveBeenCalledTimes(6);
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { state: "failed" },
    });
    // Durable intent survives: the person never removed this Mac.
    await expect(running.service.hasEnrolledRunners()).resolves.toBe(true);
  });

  it("wakes live workers and recovers restart-exhausted slots on resume, host reconnect, and manual retry", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://wake-recovery.opensteer.test");
    const running = fixture(await configuration(directory), targets, () => 0);

    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const first = childAt(running.children, 0);
    connect(first);
    await start;

    // 1. Live worker receives wake messages from resume(), wakeDeployment(), and manual retry.
    const wakeCount = (child: typeof first) =>
      child.messages.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "runner.worker.wake",
      ).length;
    const awakeCount = (child: typeof first) =>
      child.messages.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "runner.worker.power.awake",
      ).length;
    await running.service.resume();
    expect(awakeCount(first)).toBe(1);
    expect(wakeCount(first)).toBe(1);

    await running.service.wakeDeployment(target.deploymentId, { probeIfRunning: true });
    expect(wakeCount(first)).toBe(2);

    await running.service.retryDeviceConnection({ deploymentId: target.deploymentId });
    expect(wakeCount(first)).toBe(3);

    // 2. Exhaust the 5-attempt restart budget so the slot is left stopped.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const launched = running.children.length;
      childAt(running.children, launched - 1).emit("exit", 1);
      await eventually(() => running.children.length === launched + 1);
    }
    const exhaustedCount = running.children.length;
    childAt(running.children, exhaustedCount - 1).emit("exit", 1);
    await eventually(async () =>
      (await running.service.status(target.deploymentId)).runner.detail.includes(
        "until Opensteer is restarted",
      ),
    );
    expect(running.children).toHaveLength(exhaustedCount);

    // 3. System resume resets the exhausted budget and restarts the worker.
    const resumed = running.service.resume();
    await eventually(() => running.children.length === exhaustedCount + 1);
    const afterResume = childAt(running.children, exhaustedCount);
    connect(afterResume);
    await resumed;
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { state: "running" },
    });

    // 4. Exhaust again; Host reconnect (wakeDeployment) also recovers the failed slot.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const launched = running.children.length;
      childAt(running.children, launched - 1).emit("exit", 1);
      await eventually(() => running.children.length === launched + 1);
    }
    const secondExhausted = running.children.length;
    childAt(running.children, secondExhausted - 1).emit("exit", 1);
    await eventually(async () =>
      (await running.service.status(target.deploymentId)).runner.detail.includes(
        "until Opensteer is restarted",
      ),
    );
    const woken = running.service.wakeDeployment(target.deploymentId);
    await eventually(() => running.children.length === secondExhausted + 1);
    const afterWake = childAt(running.children, secondExhausted);
    connect(afterWake);
    await woken;
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { state: "running" },
    });

    // 5. Exhaust again; manual Reconnect (retryDeviceConnection) recovers the failed slot.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const launched = running.children.length;
      childAt(running.children, launched - 1).emit("exit", 1);
      await eventually(() => running.children.length === launched + 1);
    }
    const thirdExhausted = running.children.length;
    childAt(running.children, thirdExhausted - 1).emit("exit", 1);
    await eventually(async () =>
      (await running.service.status(target.deploymentId)).runner.detail.includes(
        "until Opensteer is restarted",
      ),
    );
    await running.service.retryDeviceConnection({ deploymentId: target.deploymentId });
    await eventually(() => running.children.length === thirdExhausted + 1);
    connect(childAt(running.children, thirdExhausted));
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "running",
    );
  });

  it("reports the worker's last output when it stops unexpectedly", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://diagnostics.opensteer.test");
    const running = fixture(await configuration(directory), targets, () => 10_000);

    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;

    await new Promise<void>((resolvePromise) => {
      child.stderr.write("runner: authorization failed for Bearer abcdefghijklmnop\n", () =>
        resolvePromise(),
      );
    });
    child.emit("exit", 1);
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "failed",
    );

    const status = await running.service.status(target.deploymentId);
    expect(status.runner.detail).toContain("Last output: runner: authorization failed for");
    expect(status.runner.detail).toContain("Bearer [redacted]");
    expect(status.runner.detail).not.toContain("abcdefghijklmnop");
  });

  it("keeps the worker's own log in runner.log next to its data, without its credentials", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://runner-log.opensteer.test");
    const running = fixture(await configuration(directory), targets, () => 10_000);

    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;

    const enrollmentToken = startInput(target.deploymentId).enrollmentToken;
    child.stdout.write(
      `${JSON.stringify({ level: "info", message: "Computer app inspection failed" })}\n`,
    );
    child.stderr.write(`enrolling with ${enrollmentToken} and Bearer abcdefghijklmnop\n`);
    const logPath = path.join(child.dataDirectory, "runner.log");
    await eventually(
      () => existsSync(logPath) && readFileSync(logPath, "utf8").includes("enrolling"),
    );
    const written = readFileSync(logPath, "utf8");
    expect(written).toMatch(
      / stdout \{"level":"info","message":"Computer app inspection failed"\}\n/u,
    );
    expect(written).toContain(" stderr enrolling with [redacted] and Bearer [redacted]");
    expect(written).not.toContain(enrollmentToken);
    expect(written).not.toContain("abcdefghijklmnop");
  });

  it("scrubs the worker's own proxy credentials from its last output", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://diagnostics.opensteer.test");
    const proxy = "http://alice:p@ss/word@proxy.invalid:8080";
    const running = fixture(await configuration(directory), targets, () => 10_000, undefined, {
      userEnvironment: {
        resolve: async () => ({
          ...(await testUserEnvironment(directory).resolve()),
          https_proxy: proxy,
        }),
      },
    });
    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await start;

    await new Promise<void>((resolvePromise) => {
      child.stderr.write(`runner: network error via ${proxy}\n`, () => resolvePromise());
    });
    child.emit("exit", 1);
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "failed",
    );

    const status = await running.service.status(target.deploymentId);
    expect(status.runner.detail).toContain(
      "runner: network error via http://[REDACTED]@proxy.invalid:8080",
    );
  });

  it("does not restart a crashed worker once this Mac is removed", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const target = targets.add("https://crash-disabled.opensteer.test");
    const running = fixture(await configuration(directory), targets, () => 50);

    const start = running.service.start(startInput(target.deploymentId));
    await eventually(() => running.children.length === 1);
    connect(childAt(running.children, 0));
    await start;

    childAt(running.children, 0).emit("exit", 1);
    await eventually(
      async () => (await running.service.status(target.deploymentId)).runner.state === "failed",
    );
    await removeDevice(running.service, target.deploymentId);
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 200));

    expect(running.fork).toHaveBeenCalledTimes(1);
    await expect(running.service.status(target.deploymentId)).resolves.toMatchObject({
      runner: { state: "disabled" },
    });
  });

  it("gives every enrolled slot a computer-use bridge", async () => {
    const directory = await temporaryDirectory();
    const targets = mutableTargetAuthority();
    const personal = targets.add("https://studio.connect.opensteer.test", "personal");
    const computerUse = fakeComputerUse();
    const running = fixture(await configuration(directory), targets, undefined, undefined, {
      computerUse,
    });

    const start = running.service.start(startInput(personal.deploymentId, "Studio Mac"));
    await eventually(() => running.children.length === 1);
    const child = childAt(running.children, 0);
    connect(child);
    await expect(start).resolves.toMatchObject({ runner: { state: "running" } });

    // Its own transports, iMessage through the same helper, come beside it.
    expect(child.environment.OPENSTEER_RUNNER_MODULES).toBe("agents,integrations,messaging,shell");
    expect(child.environment.OPENSTEER_COMPUTER_USE_BRIDGE_URL).toBe(
      "ws://127.0.0.1:7788/v1/computer-use",
    );
    // The token and the enrollment token are posted to the worker before
    // anything else, never placed in its environment, which any process of
    // this user could read for as long as the Runner runs.
    expect(child.messages[0]).toEqual({
      secrets: {
        OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: "c".repeat(43),
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "e".repeat(64),
      },
      type: "runner.worker.secrets",
    });
    expect(Object.keys(child.environment).filter((name) => /TOKEN|SECRET/u.test(name))).toEqual([]);
    expect(Object.values(child.environment)).not.toContain("c".repeat(43));
    expect(Object.values(child.environment)).not.toContain("e".repeat(64));
    expect(computerUse.startForSlot).toHaveBeenCalledWith(personal.deploymentId, {
      deploymentId: personal.deploymentId,
      hostInstanceId: personal.authority.document.hostInstanceId,
      runnerId: readTestIdentity(child.dataDirectory)?.runnerId,
    });

    // Removing this Mac gives the listener back: nothing keeps a loopback
    // listener for a slot that no longer exists.
    const removing = removeDevice(running.service, personal.deploymentId);
    await eventually(() => hasStopMessage(child));
    child.emit("exit", 0);
    await removing;
    expect(computerUse.stopForSlot).toHaveBeenCalledWith(personal.deploymentId);
  });

  it("exposes browser exit only to owned Account Homes and removes it on leave or sign-out", async () => {
    const config = await configuration(await temporaryDirectory());
    const targets = mutableTargetAuthority();
    const paired = targets.add("https://paired.opensteer.test");
    const owned = targets.add("https://owned.opensteer.test");
    targets.source(owned.deploymentId, {
      kind: "account",
      issuer: "https://account.example.com",
      subject: ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`),
    });

    const browserExit = {
      connect: vi.fn(),
      control: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      removeForHome: vi.fn(async () => undefined),
    };
    const running = fixture(config, targets, undefined, undefined, {
      browserExit: browserExit as unknown as LocalRunnerServiceDependencies["browserExit"],
      leaveFetch: vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    });

    // Manually paired Home: never advertised browserExit in bootstrap.
    const pairedStart = running.service.start(startInput(paired.deploymentId));
    await eventually(() => running.children.length === 1);
    const pairedChild = running.children[0]!;
    pairedChild.emit("spawn");
    connect(pairedChild);
    await pairedStart;
    expect(pairedChild.messages[0]).not.toHaveProperty("browserExit");

    // Owned Account Home: receives browserExit: true and connects with owned: true.
    const ownedStart = running.service.start(startInput(owned.deploymentId));
    await eventually(() => running.children.length === 2);
    const ownedChild = running.children[1]!;
    ownedChild.emit("spawn");
    connect(ownedChild);
    await ownedStart;
    expect(ownedChild.messages[0]).toMatchObject({ browserExit: true });
    ownedChild.emit("message", { type: "runner.worker.exit-ready", connected: true });
    await eventually(() => browserExit.connect.mock.calls.length === 1);
    expect(browserExit.connect).toHaveBeenCalledWith(
      owned.deploymentId,
      expect.any(Function),
      expect.objectContaining({ owned: true }),
    );

    // Leaving the Account Home (same path used by sign-out) removes the browser exit.
    const leaving = running.service.leaveAccountMemberships();
    await eventually(() => hasStopMessage(ownedChild));
    ownedChild.emit("exit", 0);
    await leaving;
    expect(browserExit.removeForHome).toHaveBeenCalledWith(owned.deploymentId);

    const removingPaired = removeDevice(running.service, paired.deploymentId);
    await eventually(() => hasStopMessage(pairedChild));
    pairedChild.emit("exit", 0);
    await removingPaired;
  });
});

function fakeComputerUse(
  handle: { readonly token: string; readonly url: URL } | null = {
    token: "c".repeat(43),
    url: new URL("ws://127.0.0.1:7788/v1/computer-use"),
  },
) {
  return {
    startForSlot: vi.fn(async () => handle),
    stopForSlot: vi.fn(async () => undefined),
  };
}

interface FakeSession {
  readonly id: AuthSessionId;
  deviceId: string | null;
  readonly expiresAt: string;
  readonly absoluteExpiresAt: string;
}

interface FakeHostHandlers {
  readonly revokeLegacyRunner?: (
    deploymentId: DeploymentId,
    origin: string,
    runnerId: string,
  ) => Promise<void>;
  readonly retireEnrollment?: (
    deploymentId: DeploymentId,
    origin: string,
    enrollmentId: string,
  ) => Promise<"consumed" | "expired" | "retired">;
  /** The session this Mac's partition is signed in with; one live session per Deployment by default. */
  readonly currentSession?: (deploymentId: DeploymentId) => Promise<FakeSession | null>;
  /** Holds a bind's reply after the Host committed it. */
  /** Resolves with what the Home refuses it for, if it does. */
  readonly bindReply?: () => Promise<void | {
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
  }>;
}

/**
 * The few Host answers the service asks for, keyed by Deployment like the
 * real partitioned client. Binding records the device on the session, as the
 * Host does, so a second bind sees it already bound.
 */
function fakeHost(handlers: FakeHostHandlers) {
  const sessions = new Map<DeploymentId, FakeSession>();
  /** What the Home calls each device; one it has no name for here is "". */
  const names = new Map<string, string>();
  const renames = { refuse: 0 };
  const binds: {
    deploymentId: DeploymentId;
    origin: string;
    sessionId: AuthSessionId;
    machineId: string;
    proof: { issuedAt: string; signature: string };
  }[] = [];
  const reads = { machines: 0, sessions: 0 };
  const session = async (deploymentId: DeploymentId) => {
    if (handlers.currentSession) return handlers.currentSession(deploymentId);
    let current = sessions.get(deploymentId);
    if (!current) {
      current = {
        id: createId("authSession"),
        deviceId: null,
        expiresAt: "2099-01-01T00:00:00.000Z",
        absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
      };
      sessions.set(deploymentId, current);
    }
    return current;
  };
  const api = vi.fn<NonNullable<LocalRunnerServiceDependencies["hostApi"]>>(
    (deploymentId, origin) =>
      ({
        "sessions.list": async () => {
          reads.sessions += 1;
          const current = await session(deploymentId);
          return {
            ok: true,
            data: {
              sessions: current
                ? [
                    {
                      ...current,
                      createdAt: "2026-01-01T00:00:00.000Z",
                      current: true,
                      deviceLabel: "Opensteer on Mac",
                      form: "computer",
                      lastSeenAt: "2026-01-01T00:00:00.000Z",
                    },
                  ]
                : [],
            },
          };
        },
        "machines.list": async () => {
          reads.machines += 1;
          const machines = binds.map(({ machineId: id }) => ({ id, name: names.get(id) ?? "" }));
          return { ok: true, data: { machines } };
        },
        "commands.dispatch": async (command: HostApiCommandInput) => {
          if (command.type === "machine.rename") {
            if (renames.refuse > 0) {
              renames.refuse -= 1;
              throw new Error("The connection was lost");
            }
            names.set(command.machineId, command.name);
            return { ok: true, data: { type: command.type } };
          }
          if (command.type === "machine.session.bind") {
            const current = await session(deploymentId);
            if (!current) throw new Error("No session to bind");
            const machineId = RunnerIdSchema.parse(command.machineId);
            binds.push({
              deploymentId,
              origin,
              sessionId: current.id,
              machineId,
              proof: command.proof,
            });
            const previousDeviceId = current.deviceId;
            current.deviceId = machineId;
            try {
              const error = await handlers.bindReply?.();
              if (error) {
                current.deviceId = previousDeviceId;
                return { ok: false, error };
              }
            } catch (error) {
              current.deviceId = previousDeviceId;
              throw error;
            }
            return { ok: true, data: { type: command.type } };
          }
          if (command.type === "runner.enrollment.retire") {
            if (!handlers.retireEnrollment) throw new Error("Unexpected enrollment retirement");
            const state = await handlers.retireEnrollment(
              deploymentId,
              origin,
              command.enrollmentId,
            );
            return { ok: true, data: { type: command.type, state } };
          }
          if (command.type === "machine.revoke") {
            if (!handlers.revokeLegacyRunner) throw new Error("Unexpected legacy removal");
            await handlers.revokeLegacyRunner(deploymentId, origin, command.machineId);
            return { ok: true, data: { type: command.type } };
          }
          throw new Error(`Unexpected Host command ${command.type}`);
        },
      }) as unknown as HostApiClient,
  );
  return { api, binds, names, reads, renames };
}

function fixture(
  config: DesktopConfiguration,
  targets: DesktopLocalRunnerTargetAuthority,
  restartDelayMs?: (attempt: number) => number,
  browser?: LocalRunnerServiceDependencies["browser"],
  options: {
    readonly inspectIdentity?: LocalRunnerServiceDependencies["inspectIdentity"];
    readonly assertStartAllowed?: LocalRunnerServiceDependencies["assertStartAllowed"];
    readonly assertAccountSource?: LocalRunnerServiceDependencies["assertAccountSource"];
    readonly revokeLegacyRunner?: FakeHostHandlers["revokeLegacyRunner"];
    readonly retireEnrollment?: FakeHostHandlers["retireEnrollment"];
    readonly currentSession?: FakeHostHandlers["currentSession"];
    readonly bindReply?: FakeHostHandlers["bindReply"];
    readonly leaveFetch?: typeof fetch;
    readonly fenceDeployment?: LocalRunnerServiceDependencies["fenceDeployment"];
    readonly clearDeploymentSession?: LocalRunnerServiceDependencies["clearDeploymentSession"];
    readonly computerUse?: LocalRunnerServiceDependencies["computerUse"];
    readonly profileErasure?: DesktopBrowserProfileErasure;
    readonly passwords?: LocalRunnerServiceDependencies["passwords"];
    /** A worker that answers neither the stop message nor the kill. */
    readonly stubborn?: boolean;
    readonly stopTimeouts?: LocalRunnerServiceDependencies["stopTimeouts"];
    readonly onFinishingSignIn?: LocalRunnerServiceDependencies["onFinishingSignIn"];
    readonly bindRetryDelaysMs?: LocalRunnerServiceDependencies["bindRetryDelaysMs"];
    readonly agentsStoppedSince?: LocalRunnerServiceDependencies["agentsStoppedSince"];
    readonly browserExit?: LocalRunnerServiceDependencies["browserExit"];
    readonly onUncontainedBoot?: LocalRunnerServiceDependencies["onUncontainedBoot"];
    readonly userEnvironment?: LocalRunnerServiceDependencies["userEnvironment"];
    readonly mainComputer?: LocalRunnerServiceDependencies["mainComputer"];
    readonly assertMayAttach?: LocalRunnerServiceDependencies["assertMayAttach"];
  } = {},
) {
  const children: FakeUtilityProcess[] = [];
  const fork = vi.fn<LocalRunnerServiceDependencies["fork"]>((_module, _args, forkOptions) => {
    // The real worker mints its identity and SSH host key in this directory
    // on first start and keeps them afterwards, which is what a restart must
    // leave alone and a removal must delete.
    if (
      !existsSync(identityPath(forkOptions.cwd)) ||
      !readTestIdentity(forkOptions.cwd)?.environmentId
    )
      writeTestIdentity(forkOptions.cwd, false);
    const child = new FakeUtilityProcess(
      forkOptions.env,
      forkOptions.cwd,
      options.stubborn ?? false,
    );
    children.push(child);
    return child;
  });
  const host = fakeHost({
    ...(options.retireEnrollment ? { retireEnrollment: options.retireEnrollment } : {}),
    ...(options.revokeLegacyRunner ? { revokeLegacyRunner: options.revokeLegacyRunner } : {}),
    ...(options.currentSession ? { currentSession: options.currentSession } : {}),
    ...(options.bindReply ? { bindReply: options.bindReply } : {}),
  });
  const service = new LocalRunnerService(config, {
    appVersion: "0.1.430-insider",
    ...(options.assertStartAllowed ? { assertStartAllowed: options.assertStartAllowed } : {}),
    ...(options.assertAccountSource ? { assertAccountSource: options.assertAccountSource } : {}),
    ...(options.onFinishingSignIn ? { onFinishingSignIn: options.onFinishingSignIn } : {}),
    hostApi: host.api,
    ...(options.mainComputer ? { mainComputer: options.mainComputer } : {}),
    ...(options.assertMayAttach ? { assertMayAttach: options.assertMayAttach } : {}),
    ...(options.leaveFetch ? { leaveFetch: options.leaveFetch } : {}),
    ...(options.fenceDeployment ? { fenceDeployment: options.fenceDeployment } : {}),
    ...(options.clearDeploymentSession
      ? { clearDeploymentSession: options.clearDeploymentSession }
      : {}),
    ...(browser ? { browser } : {}),
    computerName: async () => "Studio Mac",
    ...(options.profileErasure ? { profileErasure: options.profileErasure } : {}),
    ...(options.passwords ? { passwords: options.passwords } : {}),
    ...(options.computerUse ? { computerUse: options.computerUse } : {}),
    ...(options.browserExit ? { browserExit: options.browserExit } : {}),
    fork,
    inspectIdentity:
      options.inspectIdentity ?? (async (dataDirectory: string) => readTestIdentity(dataDirectory)),
    homeDirectory: config.dataDirectory,
    ...(restartDelayMs ? { restartDelayMs } : {}),
    ...(options.bindRetryDelaysMs ? { bindRetryDelaysMs: options.bindRetryDelaysMs } : {}),
    runtimeRelease: testRuntimeRelease(config.dataDirectory),
    ...(options.stopTimeouts ? { stopTimeouts: options.stopTimeouts } : {}),
    ...(options.agentsStoppedSince ? { agentsStoppedSince: options.agentsStoppedSince } : {}),
    confirmShutdown: async (_dataDirectory, proof) => proof !== undefined,
    ...(options.onUncontainedBoot ? { onUncontainedBoot: options.onUncontainedBoot } : {}),
    targets,
    userEnvironment: options.userEnvironment ?? testUserEnvironment(config.dataDirectory),
  });
  createdFixtures.push({ service, children });
  return {
    children,
    fork,
    host,
    service,
  };
}

function mutableTargetAuthority(): DesktopLocalRunnerTargetAuthority & {
  add(hostUrl: string, kind?: "personal"): DesktopLocalRunnerTarget;
  changeRoute(deploymentId: DeploymentId, hostUrl: string): void;
  notify(): void;
  restore(target: DesktopLocalRunnerTarget): void;
  source(deploymentId: DeploymentId, source: DeploymentConnectionSource): void;
  remove(deploymentId: DeploymentId): void;
} {
  const targets = new Map<DeploymentId, DesktopLocalRunnerTarget>();
  const listeners = new Set<() => void>();
  return {
    add: (hostUrl, kind = "personal") => {
      const deploymentId = createId("deployment");
      const keys = testHostAuthorityKeys();
      const authority = signTestDiscoveryEnvelope(
        {
          deploymentId,
          hostInstanceId: createId("hostInstance"),
          canonicalOrigin: "http://127.0.0.1:4310",
          hostKey: { algorithm: "Ed25519" },
          deploymentShape: { kind },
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
        deploymentShape: { kind },
        hostUrl,
        key: `${deploymentId}:1`,
      };
      targets.set(deploymentId, target);
      return target;
    },
    changeRoute: (deploymentId, hostUrl) => {
      const target = targets.get(deploymentId);
      if (!target) throw new Error("Missing test Deployment.");
      targets.set(deploymentId, { ...target, hostUrl, key: `${deploymentId}:2` });
      for (const listener of listeners) listener();
    },
    isCurrent: async (candidate) => targets.get(candidate.deploymentId)?.key === candidate.key,
    notify: () => {
      for (const listener of listeners) listener();
    },
    restore: (target) => {
      targets.set(target.deploymentId, target);
      for (const listener of listeners) listener();
    },
    source: (deploymentId, source) => {
      const target = targets.get(deploymentId);
      if (!target) throw new Error("Missing target");
      targets.set(deploymentId, { ...target, source });
    },
    remove: (deploymentId) => {
      targets.delete(deploymentId);
      for (const listener of listeners) listener();
    },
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

/** A membership file as an earlier version wrote it, whose row for `target` says `row` as well. */
async function saveEarlierMembership(
  directory: string,
  target: DesktopLocalRunnerTarget,
  row: object,
): Promise<string> {
  const file = path.join(directory, "runner", "desktop-runner.json");
  await mkdir(path.dirname(file), { recursive: true });
  const saved = {
    state: "active",
    generation: 1,
    runnerId: null,
    provenance: target.source,
    hostAuthority: target.authority,
    lastVerifiedRoute: { origin: target.hostUrl, accessRoute: target.accessRoute },
    runnerName: "Studio Mac",
    erasePending: false,
    leaveProof: null,
    ...row,
  };
  await writeFile(file, JSON.stringify({ version: 6, runners: { [target.deploymentId]: saved } }), {
    mode: 0o600,
  });
  return file;
}

function startInput(deploymentId: DeploymentId, runnerName = "Studio Mac") {
  return { deploymentId, enrollmentToken: "e".repeat(64), runnerName };
}

/** The Host's welcome is what marks a persisted identity enrolled. */
function connect(child: FakeUtilityProcess, environmentId?: null): void {
  const identity = readTestIdentity(child.dataDirectory);
  if (!identity) throw new Error("The test Runner has no persisted identity.");
  writeTestIdentity(child.dataDirectory, true, identity);
  child.emit("message", {
    environmentId: environmentId === null ? null : identity.environmentId,
    runnerId: identity.runnerId,
    type: "runner.worker.connected",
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

/** The credentials the service posted to the worker, which it posts first. */
function postedSecrets(child: FakeUtilityProcess): Readonly<Record<string, string>> {
  const posted = RunnerWorkerSecretsMessageSchema.safeParse(child.messages[0]);
  if (!posted.success) throw new Error("The worker was not sent its secrets first.");
  return posted.data.secrets;
}

async function removeDevice(service: LocalRunnerService, deploymentId: string) {
  await service.markRemoved(deploymentId);
  return service.status(deploymentId);
}

function hasStopMessage(child: FakeUtilityProcess): boolean {
  return child.messages.some(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      value.type === "runner.worker.stop",
  );
}

function childFor(children: readonly FakeUtilityProcess[], host: string): FakeUtilityProcess {
  const expected = new URL(host).toString();
  const child = children.find(({ environment }) => environment.OPENSTEER_HOST_URL === expected);
  if (!child) throw new Error(`No test Runner was launched for ${expected}.`);
  return child;
}

function hostUrl(child: FakeUtilityProcess): string | undefined {
  return child.environment.OPENSTEER_HOST_URL;
}

class FakeUtilityProcess extends EventEmitter implements UtilityProcessLike {
  readonly dataDirectory: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly messages: unknown[] = [];
  readonly stderr = new PassThrough();
  readonly stdout = new PassThrough();
  /** A worker that does not die when asked, so a test can time its exit. */
  readonly stubborn: boolean;
  exited = false;
  kills = 0;

  constructor(
    environment: Readonly<Record<string, string>>,
    dataDirectory: string,
    stubborn = false,
  ) {
    super();
    this.dataDirectory = dataDirectory;
    this.environment = environment;
    this.stubborn = stubborn;
    this.once("exit", () => {
      this.exited = true;
    });
  }

  kill(): boolean {
    this.kills += 1;
    if (!this.stubborn) this.emit("exit", 143);
    return true;
  }

  postMessage(message: unknown): void {
    this.messages.push(message);
  }
}

function childAt(children: readonly FakeUtilityProcess[], index: number): FakeUtilityProcess {
  const child = children[index];
  if (!child) throw new Error(`Missing test Runner ${index}.`);
  return child;
}

async function configuration(directory: string): Promise<DesktopConfiguration> {
  const helper = path.join(directory, "opensteer-native-fs");
  const browserHarness = path.join(directory, "browser-harness");
  const node = path.join(directory, "node");
  const skills = path.join(directory, "agent-skills");
  const worker = path.join(directory, "runner-worker.js");
  // One file per engine whose bytes a release ships, named the way
  // {@link testRuntimeRelease} names them.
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

/** Every environment name that would change what a Runner trusts. */
const untrustedTrustInputs = {
  NODE_EXTRA_CA_CERTS: "/tmp/inspection-root.pem",
  NODE_OPTIONS: "--use-openssl-ca",
  NODE_USE_SYSTEM_CA: "0",
  OPENSSL_CONF: "/tmp/openssl.cnf",
  SSL_CERT_DIR: "/tmp/certs",
  SSL_CERT_FILE: "/tmp/cert.pem",
} as const;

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
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-local-runner-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function eventually(predicate: () => boolean | Promise<boolean>): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(await predicate(), "The expected Runner state was not reached").toBe(true);
    },
    { timeout: 2_000, interval: 5 },
  );
}
