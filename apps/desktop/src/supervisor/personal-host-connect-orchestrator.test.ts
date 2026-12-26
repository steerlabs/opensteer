import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createId, type DeploymentId } from "@opensteer/core";
import {
  ConnectOperationIdSchema,
  connectLivenessRefreshIntervalMilliseconds,
  type ConnectCredentialResponse,
  type ConnectOperationId,
  type ProvisionConnectRequest,
  type RevokeConnectRequest,
  type RotateConnectCredentialRequest,
} from "@opensteer/control-plane-protocol";
import { hostKeyFingerprint } from "@opensteer/deployment-authority";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonalHostConnectControlPlane } from "@opensteer/client/connections";
import type {
  CloudflaredConnectorConfiguration,
  CloudflaredConnectorStatus,
} from "./cloudflared-connector-supervisor.js";
import {
  DesktopConnectCredentialStateSchema,
  DesktopConnectCredentialStore,
  type DesktopConnectCredentialState,
} from "../secrets/connect-credential-store.js";
import {
  PersonalHostConnectOrchestrator,
  PersonalHostConnectTeardownCoordinator,
  type PersonalHostConnectorSupervisor,
} from "./personal-host-connect-orchestrator.js";
import {
  type PersonalHostConnectProjection,
  type PersonalHostConnectRouteSource,
  type PersonalHostRuntimeRecord,
} from "./personal-host-runtime.js";
import { testPersonalHostRuntime } from "./personal-host-runtime-test-support.js";
import type { DesktopSecretCryptography } from "../secrets/protected-json-file.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("PersonalHostConnectOrchestrator", () => {
  it("scrubs a configured proxy password from Connect status", async () => {
    const proxy = "http://alice:p@ss/word@proxy.invalid:8080";
    vi.stubEnv("HTTPS_PROXY", proxy);
    try {
      const fixture = await orchestratorFixture();
      fixture.controlPlane.afterProvision = () => {
        throw new Error(`Provision failed via ${proxy}`);
      };

      await expect(fixture.orchestrator.enable()).rejects.toThrow("Provision failed");
      expect(fixture.orchestrator.status).toMatchObject({
        detail: "Provision failed via http://[REDACTED]@proxy.invalid:8080",
        state: "error",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("makes no control-plane call without an explicit Desktop-owned Host runtime", async () => {
    const fixture = await orchestratorFixture();
    fixture.runtime.current = null;

    await expect(fixture.orchestrator.reconcile()).resolves.toMatchObject({
      state: "unavailable",
    });
    await expect(fixture.orchestrator.enable()).rejects.toThrow(/Desktop-owned Personal Host/u);
    expect(fixture.controlPlane.calls).toEqual([]);
    expect(fixture.supervisor.startCalls).toHaveLength(0);
    expect(fixture.projections).toEqual([]);
  });

  it("persists a provision operation before I/O and retries the same ID after response loss", async () => {
    const fixture = await orchestratorFixture();
    fixture.controlPlane.failNextProvision = true;

    await expect(fixture.orchestrator.enable()).rejects.toThrow(/response was lost/u);
    const pending = await fixture.store.load(fixture.deploymentId);
    expect(pending).toMatchObject({
      credential: null,
      pendingOperation: { kind: "provision", operationId: fixture.operationIds[0] },
    });

    await expect(fixture.orchestrator.enable()).resolves.toMatchObject({
      generation: 1,
      state: "enabled",
    });
    const provisionCalls = fixture.controlPlane.calls.filter(
      (call): call is Extract<ControlPlaneCall, { kind: "provision" }> => call.kind === "provision",
    );
    expect(provisionCalls.map(({ request }) => request.operationId)).toEqual([
      fixture.operationIds[0],
      fixture.operationIds[0],
    ]);
    expect(fixture.operationIds).toHaveLength(1);
    expect(fixture.supervisor.startCalls).toHaveLength(1);
    expect(fixture.projections.map(({ state }) => state)).toEqual(["ready"]);
  });

  it("finishes a pending revoke before enabling with a new provision operation", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    fixture.controlPlane.failNextRevoke = true;
    await expect(fixture.teardown.disable()).rejects.toThrow(/response was lost/u);
    const pending = await fixture.store.load(fixture.deploymentId);
    const revokeOperationId = pending?.pendingOperation?.operationId;
    expect(pending).toMatchObject({
      desiredState: "disabled",
      pendingOperation: { kind: "revoke", operationId: fixture.operationIds[1] },
    });

    fixture.controlPlane.failNextRevoke = true;
    await expect(fixture.orchestrator.enable()).rejects.toThrow(/response was lost/u);
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toMatchObject({
      desiredState: "disabled",
      pendingOperation: { kind: "revoke", operationId: revokeOperationId },
    });
    expect(fixture.operationIds).toHaveLength(2);

    await expect(fixture.orchestrator.enable()).resolves.toMatchObject({
      generation: 1,
      state: "enabled",
    });
    expect(
      fixture.controlPlane.calls.map(({ kind, request }) => ({
        kind,
        operationId: request.operationId,
      })),
    ).toEqual([
      { kind: "provision", operationId: fixture.operationIds[0] },
      { kind: "revoke", operationId: revokeOperationId },
      { kind: "revoke", operationId: revokeOperationId },
      { kind: "revoke", operationId: revokeOperationId },
      { kind: "provision", operationId: fixture.operationIds[2] },
    ]);
    expect(fixture.operationIds).toHaveLength(3);
    expect(fixture.operationIds[2]).not.toBe(revokeOperationId);
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toMatchObject({
      desiredState: "enabled",
      pendingOperation: null,
    });
    expect(fixture.projections.map(({ state }) => state)).toEqual(["ready", "disabled", "ready"]);
  });

  it("persists the fresh provision after cleanup and retries it without replaying revoke", async () => {
    const fixture = await orchestratorFixture();
    const revokeOperationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
    await fixture.put({
      authority: fixture.authority,
      credential: credential(fixture.authority, 1),
      desiredState: "disabled",
      pendingOperation: { kind: "revoke", operationId: revokeOperationId },
      schemaVersion: 2,
    });
    fixture.controlPlane.failNextProvision = true;

    await expect(fixture.orchestrator.enable()).rejects.toThrow(/response was lost/u);
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toMatchObject({
      credential: null,
      desiredState: "enabled",
      pendingOperation: { kind: "provision", operationId: fixture.operationIds[0] },
    });

    await expect(fixture.orchestrator.enable()).resolves.toMatchObject({
      generation: 1,
      state: "enabled",
    });
    expect(
      fixture.controlPlane.calls.map(({ kind, request }) => ({
        kind,
        operationId: request.operationId,
      })),
    ).toEqual([
      { kind: "revoke", operationId: revokeOperationId },
      { kind: "provision", operationId: fixture.operationIds[0] },
      { kind: "provision", operationId: fixture.operationIds[0] },
    ]);
    expect(fixture.operationIds).toHaveLength(1);
    expect(fixture.projections.map(({ state }) => state)).toEqual(["disabled", "ready"]);
  });

  it("reuses the signed route generation when an enabled Connect request is repeated", async () => {
    const fixture = await orchestratorFixture();

    await expect(fixture.orchestrator.enable()).resolves.toMatchObject({
      generation: 1,
      state: "enabled",
    });
    await expect(fixture.orchestrator.enable()).resolves.toMatchObject({
      generation: 1,
      state: "enabled",
    });

    expect(fixture.routes.generation).toBe(1);
    expect(fixture.supervisor.startCalls).toHaveLength(1);
    expect(
      fixture.projections.map(({ accessRoute, state }) => ({
        generation: accessRoute?.document.route.generation,
        state,
      })),
    ).toEqual([
      { generation: 1, state: "ready" },
      { generation: 1, state: "ready" },
    ]);
  });

  it("refreshes Account liveness while the signed Connect route remains enabled", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await orchestratorFixture();
      await fixture.orchestrator.enable();
      expect(fixture.projections).toHaveLength(1);

      const refreshed = fixture.projection.waitForCalls(2);
      await vi.advanceTimersByTimeAsync(connectLivenessRefreshIntervalMilliseconds);
      await refreshed;

      expect(fixture.routes.generation).toBe(1);
      expect(fixture.supervisor.startCalls).toHaveLength(1);
      expect(fixture.projections.map(({ state }) => state)).toEqual(["ready", "ready"]);
      await fixture.orchestrator.shutdown();
      expect(fixture.projections.map(({ state }) => state)).toEqual(["ready", "ready"]);
      await vi.advanceTimersByTimeAsync(connectLivenessRefreshIntervalMilliseconds);
      expect(fixture.projections.map(({ state }) => state)).toEqual(["ready", "ready"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("explicit disable revokes a remote resource even when no local credential exists", async () => {
    const fixture = await orchestratorFixture();

    await expect(fixture.teardown.disable()).resolves.toBeUndefined();

    expect(fixture.controlPlane.calls).toHaveLength(1);
    expect(fixture.controlPlane.calls[0]).toMatchObject({ kind: "revoke" });
    expect(fixture.projections.map(({ state }) => state)).toEqual(["disabled"]);
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toBeNull();
  });

  it("fences an authority change that happens while provisioning", async () => {
    const fixture = await orchestratorFixture();
    fixture.controlPlane.afterProvision = () => {
      fixture.runtime.current = testPersonalHostRuntime({
        ...fixture.authority,
        discovery: {
          ...fixture.authority.discovery,
          hostInstanceId: createId("hostInstance"),
        },
      });
    };

    await expect(fixture.orchestrator.enable()).rejects.toThrow(/authority changed/u);
    expect(fixture.orchestrator.status.state).toBe("fenced");
    expect(fixture.supervisor.startCalls).toHaveLength(0);
    expect(fixture.projections).toEqual([]);
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toMatchObject({
      credential: null,
      pendingOperation: { kind: "provision" },
    });
  });

  it("rotates to a higher generation and durably retries revoke before clearing", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    await fixture.put({
      ...(await fixture.store.load(fixture.deploymentId))!,
      desiredState: "rotating",
      pendingOperation: {
        kind: "rotate",
        operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
      },
    });

    await expect(fixture.orchestrator.reconcile()).resolves.toMatchObject({
      generation: 2,
      state: "enabled",
    });
    expect(fixture.supervisor.rotateCalls).toHaveLength(1);
    expect(fixture.supervisor.rotateCalls[0]?.generation).toBe(2);

    fixture.controlPlane.failNextRevoke = true;
    await expect(fixture.teardown.disable()).rejects.toThrow(/response was lost/u);
    const pending = await fixture.store.load(fixture.deploymentId);
    expect(pending).toMatchObject({
      desiredState: "disabled",
      pendingOperation: { kind: "revoke" },
    });
    const revokeOperationId = pending?.pendingOperation?.operationId;

    const unlinkJournalOperationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
    expect(unlinkJournalOperationId).not.toBe(revokeOperationId);
    await expect(
      fixture.teardown.revokeResourceForUnlink(unlinkJournalOperationId),
    ).resolves.toBeUndefined();
    const revokeCalls = fixture.controlPlane.calls.filter(
      (call): call is Extract<ControlPlaneCall, { kind: "revoke" }> => call.kind === "revoke",
    );
    expect(revokeCalls.map(({ request }) => request.operationId)).toEqual([
      revokeOperationId,
      revokeOperationId,
    ]);
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toBeNull();
    expect(fixture.supervisor.status.state).toBe("stopped");
    expect(fixture.projections.map(({ state }) => state)).toEqual(["ready", "ready", "disabled"]);
  });

  it.each(["provision", "rotate"] as const)(
    "tears down persisted %s intent with Host authority and no Account management client",
    async (kind) => {
      const fixture = await orchestratorFixture();
      const interruptedOperationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
      const unlinkOperationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
      await fixture.put({
        authority: fixture.authority,
        credential: kind === "rotate" ? credential(fixture.authority, 3) : null,
        desiredState: kind === "rotate" ? "rotating" : "enabled",
        pendingOperation: { kind, operationId: interruptedOperationId },
        schemaVersion: 2,
      });

      fixture.controlPlane.failNextRevoke = true;
      await expect(fixture.teardown.revokeResourceForUnlink(unlinkOperationId)).rejects.toThrow(
        "response was lost",
      );
      await expect(fixture.store.load(fixture.deploymentId)).resolves.toMatchObject({
        desiredState: "disabled",
        pendingOperation: { kind: "revoke", operationId: unlinkOperationId },
      });
      await expect(
        fixture.teardown.revokeResourceForUnlink(unlinkOperationId),
      ).resolves.toBeUndefined();

      expect(fixture.controlPlane.calls).toEqual([
        {
          kind: "revoke",
          request: {
            hostInstanceId: fixture.authority.discovery.hostInstanceId,
            operationId: unlinkOperationId,
          },
        },
        {
          kind: "revoke",
          request: {
            hostInstanceId: fixture.authority.discovery.hostInstanceId,
            operationId: unlinkOperationId,
          },
        },
      ]);
      expect(fixture.supervisor.status.state).toBe("stopped");
      expect(fixture.projections.map(({ state }) => state)).toEqual(["disabled"]);
      await expect(fixture.store.load(fixture.deploymentId)).resolves.toBeNull();
    },
  );

  it("resumes a pending revoke while the Host route is already Off", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    fixture.controlPlane.failNextRevoke = true;
    await expect(fixture.teardown.disable()).rejects.toThrow("response was lost");
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toMatchObject({
      desiredState: "disabled",
      pendingOperation: { kind: "revoke" },
    });

    await expect(fixture.orchestrator.reconcile()).resolves.toMatchObject({ state: "disabled" });
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toBeNull();
    expect(fixture.routes.generation).toBe(2);
  });

  it("resumes a pending provision while the Host route is Off", async () => {
    const fixture = await orchestratorFixture();
    const operationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
    await fixture.put({
      authority: fixture.authority,
      credential: null,
      desiredState: "enabled",
      pendingOperation: { kind: "provision", operationId },
      schemaVersion: 2,
    });

    await expect(fixture.orchestrator.reconcile()).resolves.toMatchObject({
      generation: 1,
      state: "enabled",
    });
    expect(fixture.controlPlane.calls).toMatchObject([
      { kind: "provision", request: { operationId } },
    ]);
    expect(fixture.projections.map(({ state }) => state)).toEqual(["ready"]);
  });

  it("executes a remotely requested rotation with the Host operation identity", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    const id = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
    fixture.controlPlane.failNextRotateAfterMutation = true;
    await expect(fixture.orchestrator.rotate(id)).rejects.toThrow(/response was lost/u);
    await expect(fixture.orchestrator.rotate(id)).resolves.toMatchObject({
      generation: 2,
      state: "enabled",
    });
    expect(fixture.controlPlane.rotationMutations).toBe(1);
  });

  it("does not rerun an already-completed rotation after the rotated credential is lost locally", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    await fixture.put({
      ...(await fixture.store.load(fixture.deploymentId))!,
      desiredState: "rotating",
      pendingOperation: {
        kind: "rotate",
        operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
      },
    });
    fixture.controlPlane.failNextRotateAfterMutation = true;

    await expect(fixture.orchestrator.reconcile()).rejects.toThrow(/response was lost/u);
    await expect(fixture.orchestrator.reconcile()).resolves.toMatchObject({
      generation: 2,
      state: "enabled",
    });

    const rotateCalls = fixture.controlPlane.calls.filter(
      (call): call is Extract<ControlPlaneCall, { kind: "rotate" }> => call.kind === "rotate",
    );
    expect(rotateCalls).toHaveLength(2);
    expect(rotateCalls[0]?.request.operationId).toBe(rotateCalls[1]?.request.operationId);
    expect(fixture.controlPlane.rotationMutations).toBe(1);
  });

  it("keeps the completed revoke operation until the Host publishes disabled", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    fixture.projection.failDisabledOnce = true;

    await expect(fixture.teardown.disable()).rejects.toThrow(/projection response was lost/u);
    const pending = await fixture.store.load(fixture.deploymentId);
    const operationId = pending?.pendingOperation?.operationId;
    expect(pending).toMatchObject({ pendingOperation: { kind: "revoke" } });

    await expect(fixture.teardown.disable()).resolves.toBeUndefined();
    const calls = fixture.controlPlane.calls.filter(
      (call): call is Extract<ControlPlaneCall, { kind: "revoke" }> => call.kind === "revoke",
    );
    expect(calls.map(({ request }) => request.operationId)).toEqual([operationId, operationId]);
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toBeNull();
  });

  it("starts from a stored enabled credential but rejects one for an old authority", async () => {
    const fixture = await orchestratorFixture();
    await fixture.put(enabledState(fixture.authority, credential(fixture.authority, 7)));
    await expect(fixture.orchestrator.reconcile()).resolves.toMatchObject({
      generation: 7,
      state: "enabled",
    });
    expect(fixture.supervisor.startCalls).toHaveLength(1);

    await fixture.orchestrator.quiesce();
    expect(fixture.projections.map(({ state }) => state)).toEqual(["ready"]);
    fixture.runtime.current = testPersonalHostRuntime({
      ...fixture.authority,
      discovery: {
        ...fixture.authority.discovery,
        hostInstanceId: createId("hostInstance"),
      },
    });
    await expect(fixture.orchestrator.reconcile()).rejects.toThrow(/authority changed/u);
    expect(fixture.orchestrator.status.state).toBe("fenced");
    expect(fixture.controlPlane.calls).toHaveLength(0);
  });

  it("does not use a stored credential of another authority", async () => {
    const fixture = await orchestratorFixture();
    const earlier = testPersonalHostRuntime({
      ...fixture.authority,
      discovery: { ...fixture.authority.discovery, hostInstanceId: createId("hostInstance") },
    });
    await fixture.put(enabledState(earlier, credential(earlier, 7)));
    for (const work of [fixture.orchestrator.reconcile(), fixture.orchestrator.enable()])
      await expect(work).rejects.toThrow(/authority changed/u);
    await expect(fixture.teardown.disable()).rejects.toThrow(/authority changed/u);
    expect(fixture.orchestrator.status.state).toBe("fenced");
    expect(fixture.supervisor.startCalls).toHaveLength(0);
    expect(fixture.controlPlane.calls).toHaveLength(0);
  });

  // Failure mode: Off was tried again in the background when the Home restarted. The manager that
  // came finished it and turned on anew, and the one before revoked that.
  it("revokes nothing more once something else was stored since", async () => {
    const fixture = await orchestratorFixture();
    const revoke = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
    await fixture.put({
      ...enabledState(fixture.authority, credential(fixture.authority, 1)),
      desiredState: "disabled",
      pendingOperation: { kind: "revoke", operationId: revoke },
    });
    const begun = Promise.withResolvers<void>();
    const going = Promise.withResolvers<void>();
    fixture.routes.disableConnect = async () => {
      begun.resolve();
      await going.promise;
    };
    const earlier = fixture.orchestrator.reconcile().catch(() => undefined);
    await begun.promise;
    await fixture.orchestrator.shutdown();
    const newer = await fixture.put({
      ...enabledState(fixture.authority, credential(fixture.authority, 2)),
      pendingOperation: { kind: "repair", operationId: fixture.newOperationId() },
    });
    going.resolve();
    await earlier;
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toEqual(newer);
    expect(fixture.controlPlane.calls).toEqual([]);
    expect(fixture.projections).toEqual([]);
  });

  it("publishes honest offline/ready transitions and automatically repairs on rejected connector", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    expect(fixture.projections).toHaveLength(1);
    expect(fixture.projections[0]).toMatchObject({
      connector: { state: "healthy" },
      state: "ready",
    });

    // Transient degradation reports offline truthfully without reprovisioning.
    fixture.supervisor.status = { ...fixture.supervisor.status, state: "restarting" };
    fixture.orchestrator.onConnectorStatus(fixture.supervisor.status);
    await fixture.projection.waitForCalls(2);
    expect(fixture.projections[1]).toMatchObject({
      connector: { state: "restarting" },
      state: "offline",
    });
    expect(fixture.controlPlane.calls).toHaveLength(1);

    // Rejected connector reports offline, persists repair, reprovisions, and restarts healthy.
    fixture.supervisor.status = { ...fixture.supervisor.status, state: "rejected" };
    fixture.orchestrator.onConnectorStatus(fixture.supervisor.status);
    await fixture.projection.waitForCalls(4);
    expect(fixture.projections[2]).toMatchObject({
      connector: { state: "rejected" },
      state: "offline",
    });
    expect(fixture.projections[3]).toMatchObject({
      connector: { state: "healthy" },
      state: "ready",
    });
    expect(fixture.controlPlane.calls.filter((call) => call.kind === "provision")).toHaveLength(2);
    expect(fixture.supervisor.startCalls).toHaveLength(2);
    await fixture.orchestrator.shutdown();
  });

  it("retries non-fence failures with backoff and lets nudge() reconcile immediately", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await orchestratorFixture({
        jitter: (ms) => ms,
        retryBackoffMs: [2_000, 5_000],
      });
      fixture.controlPlane.failNextProvision = true;
      await expect(fixture.orchestrator.enable()).rejects.toThrow(/response was lost/u);
      expect(fixture.orchestrator.status.state).toBe("error");

      // Backoff retry fires after 2 s and brings Connect up cleanly.
      const ready = fixture.projection.waitForCalls(1);
      await vi.advanceTimersByTimeAsync(2_000);
      await ready;
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.orchestrator.status.state).toBe("enabled");

      // A nudge() clears backoff and refreshes immediately.
      const nudged = fixture.projection.waitForCalls(2);
      await fixture.orchestrator.nudge();
      await nudged;
      expect(fixture.projections.map(({ state }) => state)).toEqual(["ready", "ready"]);
      await fixture.orchestrator.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("self-heals when the tunnel credential is rejected during cold startup inside reconcile()", async () => {
    const fixture = await orchestratorFixture();
    await fixture.put(enabledState(fixture.authority, credential(fixture.authority, 1)));
    fixture.supervisor.rejectNextStart = true;

    const status = await fixture.orchestrator.reconcile();
    expect(status.state).toBe("enabled");
    expect(fixture.controlPlane.calls.filter((call) => call.kind === "provision")).toHaveLength(1);
    expect(fixture.supervisor.startCalls).toHaveLength(2);
    expect(fixture.projections.at(-1)).toMatchObject({
      connector: { state: "healthy" },
      state: "ready",
    });
    await fixture.orchestrator.shutdown();
  });

  it.each(["starts", "asks for its route"])(
    "says nothing more when it is shut down while it %s",
    async (underWay) => {
      const reach: boolean[] = [];
      const fixture = await orchestratorFixture({
        onConnectorReachChange: (healthy) => reach.push(healthy),
      });
      const begun = Promise.withResolvers<void>();
      const going = Promise.withResolvers<never>();
      const hang = () => {
        begun.resolve();
        return going.promise;
      };
      if (underWay === "starts") fixture.supervisor.start = hang;
      else {
        const configure = fixture.routes.configureConnect.bind(fixture.routes);
        fixture.routes.configureConnect = (home, origin) =>
          hang().catch(() => configure(home, origin));
      }
      const enabled = fixture.orchestrator.enable().catch(() => undefined);
      await begun.promise;
      await fixture.orchestrator.shutdown();
      going.reject(new Error("Opensteer Connect is stopping."));
      await enabled;
      expect(fixture.projections).toEqual([]);
      expect(reach).toEqual([]);
    },
  );

  it("writes down no repair once it is shut down", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    const before = await fixture.store.load(fixture.deploymentId);
    const loaded = Promise.withResolvers<void>();
    const going = Promise.withResolvers<void>();
    const load = fixture.store.load.bind(fixture.store);
    fixture.store.load = async (...input: Parameters<typeof load>) => {
      const state = await load(...input);
      loaded.resolve();
      await going.promise;
      return state;
    };
    const repaired = fixture.orchestrator.repair();
    await loaded.promise;
    await fixture.orchestrator.shutdown();
    going.resolve();
    await repaired;
    expect(await load(fixture.deploymentId)).toEqual(before);
    expect(fixture.controlPlane.calls).toHaveLength(1);
  });

  it("leaves what is stored alone when its rotation is answered after it was shut down", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    const asked = Promise.withResolvers<void>();
    const going = Promise.withResolvers<void>();
    const rotate = fixture.controlPlane.rotate.bind(fixture.controlPlane);
    fixture.controlPlane.rotate = async (...input) => {
      const rotated = await rotate(...input);
      asked.resolve();
      await going.promise;
      return rotated;
    };
    const rotated = fixture.orchestrator.rotate(
      ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
    );
    await asked.promise;
    await fixture.orchestrator.shutdown();
    // The manager that took its place is one rotation further by now.
    const newer = await fixture.put(
      enabledState(fixture.authority, credential(fixture.authority, 3)),
    );
    going.resolve();
    await rotated;
    await expect(fixture.store.load(fixture.deploymentId)).resolves.toEqual(newer);
  });

  it("disarms background repair and connector transitions after quiesce()", async () => {
    const fixture = await orchestratorFixture();
    await fixture.orchestrator.enable();
    expect(fixture.controlPlane.calls).toHaveLength(1);

    await fixture.orchestrator.quiesce();
    fixture.supervisor.status = { ...fixture.supervisor.status, state: "rejected" };
    fixture.orchestrator.onConnectorStatus(fixture.supervisor.status);
    await Promise.resolve();
    await Promise.resolve();
    // Late rejected event after quiesce must not trigger provision or publish.
    expect(fixture.controlPlane.calls).toHaveLength(1);
    expect(fixture.projections).toHaveLength(1);
  });

  it("applies exponential backoff on consecutive self-heal repairs and resets once healthy", async () => {
    let nowMs = Date.parse("2026-12-04T12:00:00.000Z");
    const fixture = await orchestratorFixture({
      now: () => new Date(nowMs),
      repairCooldownMs: 15_000,
    });
    await fixture.orchestrator.enable();
    expect(fixture.controlPlane.calls).toHaveLength(1);

    // First rejection triggers an immediate self-heal (cooldown = 15s -> consecutive becomes 1).
    fixture.supervisor.rejectNextStart = true;
    fixture.supervisor.status = { ...fixture.supervisor.status, state: "rejected" };
    fixture.orchestrator.onConnectorStatus(fixture.supervisor.status);
    await vi.waitFor(() => expect(fixture.controlPlane.calls).toHaveLength(2));

    // At +15s, second cooldown is 30s (15s * 2^1), so another rejection does NOT re-provision yet.
    nowMs += 15_000;
    fixture.supervisor.status = { ...fixture.supervisor.status, state: "rejected" };
    fixture.orchestrator.onConnectorStatus(fixture.supervisor.status);
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.controlPlane.calls).toHaveLength(2);

    // At +30s total, the backed-off self-heal fires and succeeds, resetting consecutive count to 0.
    nowMs += 15_000;
    fixture.supervisor.rejectNextStart = false;
    fixture.orchestrator.onConnectorStatus(fixture.supervisor.status);
    await vi.waitFor(() => expect(fixture.controlPlane.calls).toHaveLength(3));
    await vi.waitFor(() => expect(fixture.orchestrator.status.state).toBe("enabled"));
    await fixture.orchestrator.shutdown();
  });
});

async function orchestratorFixture(
  options: {
    readonly jitter?: (delayMs: number) => number;
    readonly now?: () => Date;
    readonly onConnectorReachChange?: (healthy: boolean) => void;
    readonly repairCooldownMs?: number;
    readonly retryBackoffMs?: readonly number[];
  } = {},
) {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), "opensteer-connect-orchestrator-"));
  temporaryDirectories.push(dataDirectory);
  const authority = personalHostRuntime();
  const deploymentId = authority.discovery.deploymentId;
  const runtime: { current: PersonalHostRuntimeRecord | null } = { current: authority };
  const store = new DesktopConnectCredentialStore({
    cryptography: fakeCryptography(),
    dataDirectory,
  });
  const controlPlane = new FakeControlPlane(authority);
  const supervisor = new FakeSupervisor();
  const projection = new FakeProjection();
  const routes = new FakeRoutes(authority);
  const operationIds: ConnectOperationId[] = [];
  const newOperationId = () => {
    const id = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
    operationIds.push(id);
    return id;
  };
  const teardown = new PersonalHostConnectTeardownCoordinator({
    home: authority,
    newOperationId,
    projection,
    revocation: controlPlane,
    runtime: { current: async () => runtime.current },
    store,
    supervisor,
  });
  const orchestrator = new PersonalHostConnectOrchestrator({
    controlPlane,
    home: authority,
    ...(options.jitter ? { jitter: options.jitter } : {}),
    newOperationId,
    ...(options.now ? { now: options.now } : {}),
    ...(options.onConnectorReachChange
      ? { onConnectorReachChange: options.onConnectorReachChange }
      : {}),
    projection,
    ...(options.repairCooldownMs !== undefined
      ? { repairCooldownMs: options.repairCooldownMs }
      : {}),
    ...(options.retryBackoffMs ? { retryBackoffMs: options.retryBackoffMs } : {}),
    routes,
    runtime: { current: async () => runtime.current },
    store,
    supervisor,
    teardown,
  });
  return {
    authority,
    controlPlane,
    deploymentId,
    newOperationId,
    operationIds,
    orchestrator,
    projection,
    projections: projection.calls,
    /** Stores `state`, whatever stands there. */
    put: async (state: DesktopConnectCredentialState) =>
      store.replace(deploymentId, await store.load(deploymentId), state),
    runtime,
    routes,
    store,
    supervisor,
    teardown,
  };
}

type ControlPlaneCall =
  | { readonly kind: "provision"; readonly request: ProvisionConnectRequest }
  | { readonly kind: "revoke"; readonly request: RevokeConnectRequest }
  | { readonly kind: "rotate"; readonly request: RotateConnectCredentialRequest };

class FakeControlPlane implements PersonalHostConnectControlPlane {
  readonly calls: ControlPlaneCall[] = [];
  readonly #authority: PersonalHostRuntimeRecord;
  afterProvision: (() => void) | null = null;
  failNextProvision = false;
  failNextRevoke = false;
  failNextRotateAfterMutation = false;
  #generation = 0;
  readonly #rotations = new Map<ConnectOperationId, ConnectCredentialResponse>();

  get rotationMutations(): number {
    return this.#rotations.size;
  }

  constructor(authority: PersonalHostRuntimeRecord) {
    this.#authority = authority;
  }

  async provision(
    _deploymentId: DeploymentId,
    request: ProvisionConnectRequest,
  ): Promise<ConnectCredentialResponse> {
    this.calls.push({ kind: "provision", request });
    this.#generation = Math.max(this.#generation, 1);
    this.afterProvision?.();
    if (this.failNextProvision) {
      this.failNextProvision = false;
      throw new Error("The provision response was lost.");
    }
    return credential(this.#authority, this.#generation);
  }

  async rotate(
    _deploymentId: DeploymentId,
    request: RotateConnectCredentialRequest,
  ): Promise<ConnectCredentialResponse> {
    this.calls.push({ kind: "rotate", request });
    let rotated = this.#rotations.get(request.operationId);
    if (!rotated) {
      this.#generation += 1;
      rotated = credential(this.#authority, this.#generation);
      this.#rotations.set(request.operationId, rotated);
    }
    if (this.failNextRotateAfterMutation) {
      this.failNextRotateAfterMutation = false;
      throw new Error("The rotate response was lost.");
    }
    return rotated;
  }

  async revoke(
    _deploymentId: DeploymentId,
    request: RevokeConnectRequest,
  ): Promise<{ generation: number; revoked: true }> {
    this.calls.push({ kind: "revoke", request });
    if (this.failNextRevoke) {
      this.failNextRevoke = false;
      throw new Error("The revoke response was lost.");
    }
    return { generation: this.#generation, revoked: true };
  }

  async revokeConnectResource(
    _home: PersonalHostRuntimeRecord,
    operationId: ConnectOperationId,
  ): Promise<void> {
    await this.revoke(this.#authority.discovery.deploymentId, {
      hostInstanceId: this.#authority.discovery.hostInstanceId,
      operationId,
    });
  }
}

class FakeSupervisor implements PersonalHostConnectorSupervisor {
  readonly rotateCalls: CloudflaredConnectorConfiguration[] = [];
  readonly startCalls: CloudflaredConnectorConfiguration[] = [];
  rejectNextStart = false;
  status: CloudflaredConnectorStatus = emptySupervisorStatus();

  async rotateToken(configuration: CloudflaredConnectorConfiguration): Promise<void> {
    this.rotateCalls.push(configuration);
    this.status = supervisorStatus(configuration);
  }

  async start(configuration: CloudflaredConnectorConfiguration): Promise<void> {
    this.startCalls.push(configuration);
    if (this.rejectNextStart) {
      this.rejectNextStart = false;
      this.status = { ...supervisorStatus(configuration), state: "rejected" };
      throw new Error("Opensteer Connect tunnel credential was rejected.");
    }
    this.status = supervisorStatus(configuration);
  }

  async stop(): Promise<void> {
    this.status = emptySupervisorStatus();
  }
}

class FakeProjection {
  readonly calls: PersonalHostConnectProjection[] = [];
  failDisabledOnce = false;
  readonly #waiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];

  async publish(projection: PersonalHostConnectProjection): Promise<void> {
    this.calls.push(projection);
    for (const waiter of this.#waiters.splice(0)) {
      if (this.calls.length >= waiter.count) waiter.resolve();
      else this.#waiters.push(waiter);
    }
    if (projection.state === "disabled" && this.failDisabledOnce) {
      this.failDisabledOnce = false;
      throw new Error("The Host projection response was lost.");
    }
  }

  waitForCalls(count: number): Promise<void> {
    if (this.calls.length >= count) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push({ count, resolve }));
  }
}

class FakeRoutes implements PersonalHostConnectRouteSource {
  readonly #authority: PersonalHostRuntimeRecord;
  #routeOrigin: string | null = null;
  generation = 0;

  constructor(authority: PersonalHostRuntimeRecord) {
    this.#authority = authority;
  }

  async configureConnect(_home: PersonalHostRuntimeRecord, routeOrigin: string) {
    if (routeOrigin !== this.#routeOrigin) {
      this.#routeOrigin = routeOrigin;
      this.generation += 1;
    }
    return {
      document: {
        authority: this.#authority.discovery,
        documentVersion: 2 as const,
        purpose: "opensteer-personal-access-route" as const,
        route: {
          generation: this.generation,
          kind: "connect" as const,
          origin: routeOrigin,
        },
      },
      publicKey: { algorithm: "Ed25519" as const, spki: "A".repeat(59) },
      schemaVersion: 1 as const,
      signature: "A".repeat(86),
    };
  }

  async disableConnect(): Promise<void> {
    if (this.#routeOrigin !== null) {
      this.#routeOrigin = null;
      this.generation += 1;
    }
  }
}

function personalHostRuntime(): PersonalHostRuntimeRecord {
  return testPersonalHostRuntime({
    discovery: {
      canonicalOrigin: "http://127.0.0.1:4310",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: {
        kind: "personal" as const,
      },
    },
    localOrigin: "http://127.0.0.1:4310",
    observedAt: "2026-08-11T10:00:00.000Z",
    ownership: "desktop-personal-host-supervisor",
    schemaVersion: 2,
    state: "ready",
    verification: "signed-loopback-discovery",
  });
}

function credential(
  authority: PersonalHostRuntimeRecord,
  generation: number,
): ConnectCredentialResponse {
  const discovery = authority.discovery;
  return {
    canonicalOrigin: discovery.canonicalOrigin,
    deploymentId: discovery.deploymentId,
    connectorCredentialGeneration: generation,
    hostInstanceId: discovery.hostInstanceId,
    hostKeyFingerprint: hostKeyFingerprint(authority.discoveryEnvelope.publicKey.spki),
    routeOrigin: `https://personal-${generation}.connect.opensteer.test`,
    tunnelToken: `eyJ${generation}${"x".repeat(80)}`,
  };
}

function enabledState(
  authority: PersonalHostRuntimeRecord,
  connectCredential: ConnectCredentialResponse,
) {
  return DesktopConnectCredentialStateSchema.parse({
    authority,
    credential: connectCredential,
    desiredState: "enabled",
    pendingOperation: null,
    schemaVersion: 2,
  });
}

function fakeCryptography(): DesktopSecretCryptography {
  return {
    decryptStringAsync: async (encrypted) => ({
      result: Buffer.from(encrypted.toString("utf8"), "base64").toString("utf8"),
      shouldReEncrypt: false,
    }),
    encryptStringAsync: async (plaintext) =>
      Buffer.from(Buffer.from(plaintext, "utf8").toString("base64"), "utf8"),
    getSelectedStorageBackend: () => "gnome_libsecret",
    isAsyncEncryptionAvailable: async () => true,
  };
}

function emptySupervisorStatus(): CloudflaredConnectorStatus {
  return {
    deploymentId: null,
    generation: null,
    hostInstanceId: null,
    lastError: null,
    lastHealthyAt: null,
    restartAttempt: 0,
    state: "stopped",
  };
}

function supervisorStatus(
  configuration: CloudflaredConnectorConfiguration,
): CloudflaredConnectorStatus {
  return {
    deploymentId: configuration.discovery.deploymentId,
    generation: configuration.generation,
    hostInstanceId: configuration.discovery.hostInstanceId,
    lastError: null,
    lastHealthyAt: "2026-08-11T10:00:00.000Z",
    restartAttempt: 0,
    state: "healthy",
  };
}
