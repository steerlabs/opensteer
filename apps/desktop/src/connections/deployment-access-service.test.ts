import { CompanyAttachRule } from "../company/company-attach.js";
import {
  ClientOperationError,
  HostTransportError,
  type AccountDestination,
  type AccountOpensteer,
} from "@opensteer/client/connections";
import { DeploymentIdSchema, createId } from "@opensteer/core";
import {
  DesktopDeploymentSummarySchema,
  type DeploymentAccessUnavailable,
  type DesktopAccountAuthState,
  type DesktopPersonalAccountLinkStatus,
} from "@opensteer/protocol/desktop";
import { describe, expect, it, vi } from "vitest";
import type { HostSessionObservation } from "@opensteer/client/auth";
import {
  DeploymentAccessRefusal,
  DeploymentAccessService,
  classifyPortFailure,
  signOutUnsavedSentence,
  type CatalogProjection,
  type DeploymentAccessPort,
  type DeploymentAccessPorts,
  type DeploymentProbeOutcome,
} from "./deployment-access-service.js";
import type {
  MainComputerMarks,
  PendingSignOut,
  StoredMainComputerMarks,
} from "./main-computer.js";

describe("DeploymentAccessService", () => {
  it("executes effects, feeds results back, and publishes immutable revisions", async () => {
    const fixture = fakePorts();
    const service = new DeploymentAccessService(fixture.ports);
    const revisions: number[] = [];
    service.subscribe((snapshot) => revisions.push(snapshot.revision));
    await service.initialize();

    const initialized = service.snapshot();
    expect(initialized.revision).toBeGreaterThan(0);
    expect(Object.isFrozen(initialized)).toBe(true);
    await service.signIn();
    expect(fixture.beginSignIn).toHaveBeenCalledOnce();
    expect(service.snapshot().account.status).toBe("authorizing");
    expect(revisions.at(-1)).toBe(service.snapshot().revision);
    expect(new Set(revisions).size).toBe(revisions.length);
    service.dispose();
  });

  it("signs in with the provider chosen, and offers the waiting page again only while it waits", async () => {
    const fixture = fakePorts();
    const reopenSignIn = vi.fn(async () => undefined);
    const signInUrl = vi.fn(() => "https://account.opensteer.test/oauth/authorize?state=s");
    const service = new DeploymentAccessService({
      ...fixture.ports,
      account: { ...fixture.ports.account, reopenSignIn, signInUrl },
    });
    await service.initialize();
    expect(service.signInLink()).toBeNull();
    await expect(service.reopenSignIn()).rejects.toThrow();
    expect(reopenSignIn).not.toHaveBeenCalled();

    await service.signIn("google");
    expect(fixture.beginSignIn).toHaveBeenCalledExactlyOnceWith("google");
    expect(service.signInLink()).toBe("https://account.opensteer.test/oauth/authorize?state=s");
    await service.reopenSignIn();
    expect(reopenSignIn).toHaveBeenCalledOnce();

    fixture.emitAccount(signedInAccount());
    await settle();
    expect(service.signInLink()).toBeNull();
    service.dispose();
  });

  it("releases Account authorization when the credential source reports sign-in", async () => {
    const fixture = fakePorts();
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();

    await service.signIn();
    fixture.emitAccount(signedInAccount());
    await settle();

    expect(service.snapshot().account.status).toBe("signed-in");
    await expect(service.signOut()).resolves.toBeUndefined();
    service.dispose();
  });

  it("keeps main attachment one-shot until the renderer requests another attempt", async () => {
    const target = deployment();
    const fixture = fakePorts({ deployments: [target] });
    fixture.establish
      .mockRejectedValueOnce(new HostTransportError("unreachable"))
      .mockResolvedValueOnce({
        attachmentKey: target.key!,
        deploymentId: target.id,
        outcome: "ready",
      });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await service.select(target.id);

    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(service.snapshot().deployments[0]).toMatchObject({
      failure: { retryable: true },
      status: "offline",
    });
    await service.retry();
    await settle();
    expect(fixture.establish).toHaveBeenCalledTimes(2);
    expect(service.snapshot().deployments[0]?.status).toBe("connected");
    service.dispose();
  });

  it("gives every row one status from the authority that knows it, and names the repair", async () => {
    const local = deployment({
      kind: "personal" as const,
      name: "This Mac",
      onThisComputer: true,
      source: "this-device",
    });
    const server = deployment({ name: "Server" });
    const fixture = fakePorts({
      deployments: [local, server],
      personal: { ...readyPersonalStatus, deploymentId: local.id },
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await service.checkDeployments();

    // Nothing is attached, and every row still says what its own authority
    // knows — a Home at its own address that was never opened is not "Starting…".
    expect(service.snapshot().deployments.map(({ statusInfo }) => statusInfo)).toEqual([
      { reason: null, status: "ready" },
      { reason: null, status: "ready" },
    ]);
    expect(service.snapshot().deployments.map(({ status }) => status)).toEqual(["idle", "idle"]);
    expect(service.snapshot().deployments.map(({ availableActions }) => availableActions)).toEqual([
      ["select"],
      ["select"],
    ]);
    service.dispose();
  });

  it("carries a degraded local stack into the snapshot even while it is connected", async () => {
    const local = deployment({
      kind: "personal" as const,
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      name: "This Mac",
      onThisComputer: true,
      source: "this-device",
    });
    const fixture = fakePorts({
      deployments: [local],
      personal: { ...readyPersonalStatus, deploymentId: local.id },
      selectedDeploymentId: local.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connected");

    fixture.emitPersonal({
      ...readyPersonalStatus,
      deploymentId: local.id,
      issue: {
        code: "runner-unavailable",
        component: "runner",
        detail: "Local agents are not running.",
        repairAction: "open-diagnostics",
      },
      state: "degraded",
    });
    await settle();

    expect(service.snapshot().deployments[0]).toMatchObject({
      status: "connected",
      statusInfo: { reason: "Local agents are not running.", status: "attention" },
    });
    service.dispose();
  });

  it("restarts a down local Personal stack before retrying its attachment", async () => {
    const local = deployment({ kind: "personal", onThisComputer: true, source: "this-device" });
    const down = {
      ...personalStatus,
      deploymentId: local.id,
      state: "degraded" as const,
      canStart: true,
    };
    const fixture = fakePorts({
      deployments: [local],
      personal: down,
      selectedDeploymentId: local.id,
    });
    vi.mocked(fixture.ports.personal.start).mockImplementation(async () => {
      const ready = { ...readyPersonalStatus, deploymentId: local.id };
      fixture.emitPersonal(ready);
      return ready;
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    expect(service.snapshot().deployments[0]?.availableActions).toContain("retry");
    await service.retry();
    await settle();
    expect(fixture.ports.personal.start).toHaveBeenCalledOnce();
    expect(fixture.establish).toHaveBeenCalledOnce();
    service.dispose();
  });

  it("holds a returning local attachment until the Personal Host is ready", async () => {
    const local = deployment({
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      name: "This Mac",
      onThisComputer: true,
      source: "this-device",
    });
    const checking = {
      ...personalStatus,
      canStart: false,
      deploymentId: local.id,
      state: "checking" as const,
      step: "checking-computer" as const,
    };
    const fixture = fakePorts({
      deployments: [local],
      personal: checking,
      selectedDeploymentId: local.id,
    });
    const service = new DeploymentAccessService(fixture.ports);

    await service.initialize();
    await settle();

    expect(fixture.establish).not.toHaveBeenCalled();
    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: [],
      failure: null,
      status: "idle",
      statusInfo: { reason: null, status: "starting" },
    });

    fixture.emitPersonal({
      ...readyPersonalStatus,
      deploymentId: local.id,
      components: {
        ...readyPersonalStatus.components,
        runner: { state: "starting", version: null },
        browser: { state: "starting", version: null },
      },
    });
    await settle();

    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(service.snapshot().deployments[0]?.status).toBe("connected");
    service.dispose();
  });

  it("never publishes (ready, idle) while a returning local startup transitions to connecting", async () => {
    const local = deployment({
      attachmentKey: "owner",
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      name: "This Mac",
      onThisComputer: true,
      source: "this-device",
    });
    const starting = {
      ...personalStatus,
      canStart: false,
      deploymentId: local.id,
      state: "starting" as const,
      step: "starting-host" as const,
    };
    const ready = { ...readyPersonalStatus, deploymentId: local.id };
    const fixture = fakePorts({
      deployments: [{ ...local, access: "native", key: "native" }],
      personal: starting,
      selectedDeploymentId: local.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    const observed: Array<{
      personalState: string | null;
      selectedStatus: string | null;
    }> = [];
    const record = (snap: ReturnType<DeploymentAccessService["snapshot"]>) => {
      observed.push({
        personalState: snap.personalSetup?.state ?? null,
        selectedStatus: snap.deployments.find(({ id }) => id === local.id)?.status ?? null,
      });
    };
    service.subscribe(record);

    await service.initialize();
    await settle();
    expect(fixture.establish).not.toHaveBeenCalled();

    // Defer the catalog reload and resolve personalAccount.status() before it finishes.
    const catalogRead = Promise.withResolvers<CatalogProjection>();
    vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(catalogRead.promise);
    fixture.personalAccountStatus.mockResolvedValueOnce({
      account: null,
      deploymentId: local.id,
      displayName: "This Mac",
      status: "unlinked",
      unlinkStep: null,
    });

    fixture.emitPersonal(ready);
    await settle();
    // Synchronous snapshot() while catalog reload is still in flight must not leak (ready, idle).
    record(service.snapshot());

    fixture.replaceCatalog({ deployments: [local], selectedDeploymentId: local.id });
    catalogRead.resolve({
      deployments: [local],
      revision: 2,
      selectedDeploymentId: local.id,
    });
    await settle();

    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(service.snapshot().personalSetup?.state).toBe("ready");
    expect(service.snapshot().deployments[0]?.status).toBe("connected");
    expect(
      observed.filter(
        ({ personalState, selectedStatus }) =>
          personalState === "ready" && selectedStatus === "idle",
      ),
    ).toEqual([]);
    service.dispose();
  });

  it("handles cancel, reselection, out-of-order reads, null keys, and catalog failures while ready is staged", async () => {
    const local = deployment({
      attachmentKey: "owner",
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      name: "This Mac",
      onThisComputer: true,
      source: "this-device",
    });
    const remote = deployment({ name: "Server" });
    const starting = {
      ...personalStatus,
      canStart: false,
      deploymentId: local.id,
      state: "starting" as const,
      step: "starting-host" as const,
    };
    const ready = { ...readyPersonalStatus, deploymentId: local.id };

    // 1) Out-of-order catalog reads keep staged ready until the winning read lands.
    {
      const fixture = fakePorts({
        deployments: [{ ...local, access: "native", key: "native" }],
        personal: starting,
        selectedDeploymentId: local.id,
      });
      const service = new DeploymentAccessService(fixture.ports);
      const leaked: unknown[] = [];
      service.subscribe((snap) => {
        if (snap.personalSetup?.state === "ready" && snap.deployments[0]?.status === "idle") {
          leaked.push(snap);
        }
      });
      await service.initialize();
      await settle();
      const first = Promise.withResolvers<CatalogProjection>();
      const second = Promise.withResolvers<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read)
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      fixture.emitPersonal(ready);
      fixture.emitCatalog({ deployments: [local], selectedDeploymentId: local.id });
      first.resolve({
        deployments: [{ ...local, access: "native", key: "native" }],
        revision: 2,
        selectedDeploymentId: local.id,
      });
      await settle();
      expect(service.snapshot().personalSetup?.state).toBe("starting");
      fixture.replaceCatalog({ deployments: [local], selectedDeploymentId: local.id });
      second.resolve({ deployments: [local], revision: 3, selectedDeploymentId: local.id });
      await settle();
      expect(leaked).toEqual([]);
      expect(fixture.establish).toHaveBeenCalledOnce();
      expect(service.snapshot().deployments[0]?.status).toBe("connected");
      service.dispose();
    }

    // 2) Cancel while ready is staged commits ready + idle cleanly and never attaches on late reload.
    {
      const fixture = fakePorts({
        deployments: [{ ...local, access: "native", key: "native" }],
        personal: starting,
        selectedDeploymentId: local.id,
      });
      const service = new DeploymentAccessService(fixture.ports);
      await service.initialize();
      await settle();
      await service.signIn();
      const read = Promise.withResolvers<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(read.promise);
      fixture.emitPersonal(ready);
      await service.cancel();
      expect(service.snapshot().personalSetup?.state).toBe("ready");
      expect(service.snapshot().deployments[0]?.status).toBe("idle");
      read.resolve({ deployments: [local], revision: 2, selectedDeploymentId: local.id });
      await settle();
      expect(fixture.establish).not.toHaveBeenCalled();
      service.dispose();
    }

    // 3) Null key after reload surfaces needs-remote-access instead of idle.
    {
      const fixture = fakePorts({
        deployments: [{ ...local, access: "native", key: "native" }],
        personal: starting,
        selectedDeploymentId: local.id,
      });
      const service = new DeploymentAccessService(fixture.ports);
      await service.initialize();
      await settle();
      const read = Promise.withResolvers<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(read.promise);
      fixture.emitPersonal(ready);
      read.resolve({
        deployments: [{ ...local, access: null, key: null }],
        revision: 2,
        selectedDeploymentId: local.id,
      });
      await settle();
      expect(fixture.establish).not.toHaveBeenCalled();
      expect(service.snapshot().personalSetup?.state).toBe("ready");
      expect(service.snapshot().deployments[0]?.status).toBe("needs-remote-access");
      service.dispose();
    }

    // 4) Catalog read failure while ready is staged reports repair-required and never leaks (ready, idle).
    {
      const fixture = fakePorts({
        deployments: [{ ...local, access: "native", key: "native" }],
        personal: starting,
        selectedDeploymentId: local.id,
      });
      const service = new DeploymentAccessService(fixture.ports);
      const leaked: unknown[] = [];
      service.subscribe((snap) => {
        if (snap.personalSetup?.state === "ready" && snap.deployments[0]?.status === "idle") {
          leaked.push(snap);
        }
      });
      await service.initialize();
      await settle();
      vi.mocked(fixture.ports.catalog.read).mockRejectedValueOnce(new Error("disk read failed"));
      fixture.emitPersonal(ready);
      await settle();
      expect(leaked).toEqual([]);
      expect(service.snapshot().personalSetup?.state).toBe("repair-required");
      service.dispose();
    }

    // 5) Reselection while ready is staged commits ready without attaching the old local deployment.
    {
      const fixture = fakePorts({
        deployments: [{ ...local, access: "native", key: "native" }, remote],
        personal: starting,
        selectedDeploymentId: local.id,
      });
      const service = new DeploymentAccessService(fixture.ports);
      await service.initialize();
      await settle();
      const read = Promise.withResolvers<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(read.promise);
      fixture.emitPersonal(ready);
      await service.select(remote.id);
      read.resolve({ deployments: [local, remote], revision: 2, selectedDeploymentId: local.id });
      await settle();
      expect(fixture.establish).toHaveBeenCalledExactlyOnceWith(remote.id, true);
      expect(service.snapshot().personalSetup?.state).toBe("ready");
      service.dispose();
    }

    // 6) Startup when local Personal Host is already ready never leaks (ready, idle), even while signed in.
    {
      const fixture = fakePorts({
        deployments: [local],
        personal: ready,
        selectedDeploymentId: local.id,
      });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const syncGate = Promise.withResolvers<{
        changed: boolean;
        destination: null;
        owned: readonly string[];
        unavailable: readonly DeploymentAccessUnavailable[];
      }>();
      vi.mocked(fixture.ports.directory.syncAccountDeployments).mockReturnValueOnce(
        syncGate.promise,
      );
      const service = new DeploymentAccessService(fixture.ports);
      const leaked: unknown[] = [];
      service.subscribe((snap) => {
        if (snap.personalSetup?.state === "ready" && snap.deployments[0]?.status === "idle") {
          leaked.push(snap);
        }
      });
      const initializing = service.initialize();
      await settle();
      expect(service.snapshot().deployments[0]?.status).toBe("connected");
      syncGate.resolve({ changed: false, destination: null, owned: [], unavailable: [] });
      await initializing;
      expect(leaked).toEqual([]);
      expect(fixture.establish).toHaveBeenCalledOnce();
      service.dispose();
    }

    // 7) Held local restart with simultaneous key rotation attaches once and never leaks (ready, idle).
    {
      const first = deployment({
        attachmentKey: "owner:1",
        kind: "personal",
        lastUsedAt: "2026-08-20T10:00:00.000Z",
        name: "This Mac",
        onThisComputer: true,
        source: "this-device",
      });
      const firstReady = { ...readyPersonalStatus, deploymentId: first.id };
      const fixture = fakePorts({
        deployments: [first],
        personal: firstReady,
        selectedDeploymentId: first.id,
      });
      const service = new DeploymentAccessService(fixture.ports);
      const leaked: unknown[] = [];
      service.subscribe((snap) => {
        if (snap.personalSetup?.state === "ready" && snap.deployments[0]?.status === "idle") {
          leaked.push(snap);
        }
      });
      await service.initialize();
      await settle();
      fixture.replaceCatalog({
        deployments: [{ ...first, access: "native", key: "native" }],
        selectedDeploymentId: first.id,
      });
      fixture.emitPersonal({ ...firstReady, canStart: true, state: "degraded", step: null });
      await settle();
      const rotated = { ...first, key: "owner:2" };
      const read = Promise.withResolvers<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(read.promise);
      fixture.emitPersonal(firstReady);
      fixture.replaceCatalog({ deployments: [rotated], selectedDeploymentId: first.id });
      read.resolve({ deployments: [rotated], revision: 3, selectedDeploymentId: first.id });
      await settle();
      expect(leaked).toEqual([]);
      expect(fixture.establish).toHaveBeenCalledTimes(2);
      expect(service.snapshot().deployments[0]).toMatchObject({
        attachmentKey: "owner:2",
        status: "connected",
      });
      service.dispose();
    }

    // 8) First-time setup (createPersonalDeployment) never leaks (ready, idle) before catalog reload attaches.
    {
      const created = deployment({
        attachmentKey: "owner",
        kind: "personal",
        lastUsedAt: "2026-08-20T10:00:00.000Z",
        name: "This Mac",
        onThisComputer: true,
        source: "this-device",
      });
      const createdReady = { ...readyPersonalStatus, deploymentId: created.id };
      const fixture = fakePorts({
        accountFree: true,
        deployments: [],
        personal: {
          ...personalStatus,
          canStart: true,
          deploymentId: null,
          state: "stopped",
          step: null,
        },
      });
      const startGate = Promise.withResolvers<DeploymentAccessPorts["personal"]["status"]>();
      vi.mocked(fixture.ports.personal.start).mockReturnValueOnce(startGate.promise);
      const service = new DeploymentAccessService(fixture.ports);
      const leaked: unknown[] = [];
      service.subscribe((snap) => {
        if (
          snap.personalSetup?.state === "ready" &&
          snap.deployments.find(({ id }) => id === created.id)?.status === "idle"
        ) {
          leaked.push(snap);
        }
      });
      await service.initialize();
      const creating = service.createPersonalDeployment();
      fixture.replaceCatalog({ deployments: [created], selectedDeploymentId: created.id });
      const catalogRead = Promise.withResolvers<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(catalogRead.promise);
      fixture.emitPersonal(createdReady);
      expect(service.snapshot().personalSetup?.state).not.toBe("ready");
      catalogRead.resolve({
        deployments: [created],
        revision: 2,
        selectedDeploymentId: created.id,
      });
      await settle();
      expect(fixture.establish).toHaveBeenCalledOnce();
      expect(service.snapshot().deployments[0]?.status).toBe("connected");

      // A subsequent supervisor ready update while create-personal is still active must not re-establish.
      const updatedReady = {
        ...createdReady,
        components: {
          ...createdReady.components,
          runner: { state: "ready" as const, version: "1.0.0" },
        },
      };
      fixture.emitPersonal(updatedReady);
      await settle();
      startGate.resolve(updatedReady);
      await creating;
      await settle();
      expect(leaked).toEqual([]);
      expect(fixture.establish).toHaveBeenCalledOnce();
      expect(service.snapshot().personalSetup?.state).toBe("ready");
      expect(service.snapshot().personalSetup?.components.runner.state).toBe("ready");
      expect(service.snapshot().deployments[0]?.status).toBe("connected");
      service.dispose();
    }

    // 9) Reselecting the same local Host keeps staged ready held even if an earlier catalog read resolves while catalog.select() is pending.
    {
      const fixture = fakePorts({
        deployments: [{ ...local, access: "native", key: "native" }],
        personal: starting,
        selectedDeploymentId: local.id,
      });
      const closeGate = Promise.withResolvers<void>();
      const selectGate = Promise.withResolvers<CatalogProjection>();
      vi.mocked(fixture.ports.hostSession.closeCurrent).mockReturnValueOnce(closeGate.promise);
      vi.mocked(fixture.ports.catalog.select).mockReturnValueOnce(selectGate.promise);
      const service = new DeploymentAccessService(fixture.ports);
      const leaked: unknown[] = [];
      const check = (snap: ReturnType<DeploymentAccessService["snapshot"]>) => {
        if (snap.personalSetup?.state === "ready" && snap.deployments[0]?.status === "idle") {
          leaked.push(snap);
        }
      };
      service.subscribe(check);
      await service.initialize();
      await settle();
      const read = Promise.withResolvers<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(read.promise);
      fixture.emitPersonal(ready);
      const reselecting = service.select(local.id);
      check(service.snapshot());
      expect(service.snapshot().personalSetup?.state).toBe("starting");
      fixture.replaceCatalog({ deployments: [local], selectedDeploymentId: local.id });
      closeGate.resolve();
      await settle();
      // Earlier reload fails, then a recovery read succeeds, AND an overlapping select() of the same Home adopts the open in flight,
      // all while catalog.select() is still in flight: none of them may release the guard or leak (ready, idle).
      read.reject(new Error("transient catalog read failure"));
      await settle();
      check(service.snapshot());
      fixture.emitCatalog({ deployments: [local], selectedDeploymentId: local.id });
      await settle();
      check(service.snapshot());
      // Opening the same Home again is the open already under way: it adopts that outcome.
      const again = service.select(local.id);
      check(service.snapshot());
      expect(service.snapshot().personalSetup?.state).toBe("starting");
      selectGate.resolve({ deployments: [local], revision: 3, selectedDeploymentId: local.id });
      await reselecting;
      await expect(again).resolves.toBeUndefined();
      expect(fixture.ports.catalog.select).toHaveBeenCalledTimes(1);
      await settle();
      expect(leaked).toEqual([]);
      expect(fixture.establish).toHaveBeenCalledOnce();
      expect(service.snapshot().personalSetup?.state).toBe("ready");
      expect(service.snapshot().deployments[0]?.status).toBe("connected");
      service.dispose();
    }

    // 10) Startup initialize() does not overwrite a newer catalog notification that landed during a slow account read.
    {
      const accountGate = Promise.withResolvers<DesktopAccountAuthState>();
      const fixture = fakePorts({ deployments: [] });
      fixture.currentState.mockReturnValueOnce(accountGate.promise);
      const service = new DeploymentAccessService(fixture.ports);
      const initializing = service.initialize();
      await settle();
      fixture.emitCatalog({ deployments: [local], selectedDeploymentId: local.id });
      await settle();
      accountGate.resolve({
        account: { available: true, detail: null, identity: null, status: "signed-out" },
        schemaVersion: 2,
      });
      await initializing;
      expect(service.snapshot().selectedDeploymentId).toBe(local.id);
      service.dispose();
    }
  });

  it("holds a connected local attachment through a Host restart until the supervisor is ready", async () => {
    const owner = deployment({
      attachmentKey: "owner:first",
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      onThisComputer: true,
      source: "this-device",
    });
    const ready = { ...readyPersonalStatus, deploymentId: owner.id };
    const fixture = fakePorts({
      deployments: [owner],
      personal: ready,
      selectedDeploymentId: owner.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(service.snapshot().deployments[0]?.status).toBe("connected");

    // The Host crashed: no runtime, so the row resolves to its loopback address.
    const restarting = { ...ready, canStart: true, state: "degraded" as const, step: null };
    fixture.replaceCatalog({
      deployments: [{ ...owner, access: "native", key: "native" }],
      selectedDeploymentId: owner.id,
    });
    fixture.emitPersonal(restarting);
    await settle();
    // The new Host is serving, but its owner claim and Runner are not back yet.
    fixture.replaceCatalog({
      deployments: [{ ...owner, key: "owner:second" }],
      selectedDeploymentId: owner.id,
    });
    fixture.emitPersonal({ ...restarting, step: "starting-host" });
    await settle();

    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(service.snapshot().deployments[0]).toMatchObject({
      attachmentKey: "owner:second",
      failure: null,
      status: "connecting",
    });

    fixture.emitPersonal(ready);
    await settle();

    expect(fixture.establish).toHaveBeenCalledTimes(2);
    expect(service.snapshot().deployments[0]).toMatchObject({
      attachmentKey: "owner:second",
      status: "connected",
    });

    // The next restart's new key and its ready arrive in one read: one establishment.
    fixture.replaceCatalog({
      deployments: [{ ...owner, access: "native", key: "native" }],
      selectedDeploymentId: owner.id,
    });
    fixture.emitPersonal(restarting);
    await settle();
    fixture.replaceCatalog({
      deployments: [{ ...owner, key: "owner:third" }],
      selectedDeploymentId: owner.id,
    });
    fixture.emitPersonal(ready);
    await settle();
    expect(fixture.establish).toHaveBeenCalledTimes(3);
    expect(service.snapshot().deployments[0]).toMatchObject({
      attachmentKey: "owner:third",
      status: "connected",
    });

    // A restart that gives up leaves the row to the supervisor's own failure.
    fixture.replaceCatalog({
      deployments: [{ ...owner, access: "native", key: "native" }],
      selectedDeploymentId: owner.id,
    });
    fixture.emitPersonal(restarting);
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connecting");
    fixture.emitPersonal({ ...restarting, state: "repair-required" });
    await settle();

    expect(fixture.establish).toHaveBeenCalledTimes(3);
    expect(service.snapshot().deployments[0]).toMatchObject({ failure: null, status: "idle" });
    service.dispose();
  });

  it("opens the place a move brought here, whatever the window's connection to it was", async () => {
    const elsewhere = deployment({ source: "account" });
    const other = deployment({ source: "account" });
    const here = {
      ...deployment({ id: elsewhere.id, onThisComputer: true, source: "this-device" }),
      key: "owner:here",
    };
    const ready = { ...readyPersonalStatus, deploymentId: here.id };
    const withoutRoute = { ...here, access: null, key: null };
    for (const { open, choosesOther = false } of [
      { open: true },
      // The computer it moves from was silent before, so this window never got in.
      { open: false },
      { open: true, choosesOther: true },
    ]) {
      const fixture = fakePorts({
        deployments: [open ? elsewhere : { ...elsewhere, access: null, key: null }, other],
        selectedDeploymentId: elsewhere.id,
      });
      fixture.currentState.mockResolvedValue(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports);
      await service.initialize();
      if (open) await service.select(elsewhere.id);
      await settle();
      const status = () => service.snapshot().deployments.find(({ id }) => id === here.id)?.status;
      expect(status()).toBe(open ? "connected" : "needs-remote-access");

      // Its Host is set up here, runs, and only then has the place its new route.
      fixture.replaceCatalog({ deployments: [withoutRoute, other], selectedDeploymentId: here.id });
      fixture.emitPersonal({ ...ready, canStart: true, state: "stopped", step: null });
      await settle();
      fixture.emitPersonal(ready);
      await settle();
      fixture.replaceCatalog({ deployments: [here, other], selectedDeploymentId: here.id });
      if (choosesOther) await service.select(other.id);
      await settle();
      const before = fixture.establish.mock.calls.length;

      service.openMoved(here.id);
      await settle();
      expect(fixture.establish).toHaveBeenCalledTimes(before + (choosesOther ? 0 : 1));
      expect(status()).toBe(choosesOther ? "idle" : "connected");
      service.dispose();
    }
  });

  it("attaches a restarted local Host once, whatever order its reads and Retry finish in", async () => {
    const owner = deployment({
      attachmentKey: "owner",
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      onThisComputer: true,
      source: "this-device",
    });
    const ready = { ...readyPersonalStatus, deploymentId: owner.id };
    const restarting = { ...ready, canStart: true, state: "degraded" as const, step: null };
    const fixture = fakePorts({
      deployments: [owner],
      personal: ready,
      selectedDeploymentId: owner.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    const down = { deployments: [{ ...owner, access: "native" as const, key: "native" }] };
    const crash = async () => {
      fixture.replaceCatalog({ ...down, selectedDeploymentId: owner.id });
      fixture.emitPersonal(restarting);
      await settle();
      expect(service.snapshot().deployments[0]?.status).toBe("connecting");
    };
    const read = () => {
      const pending = Promise.withResolvers<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(pending.promise);
      return pending;
    };
    const back = (revision: number) => ({
      deployments: [owner],
      revision,
      selectedDeploymentId: owner.id,
    });

    // The Host serves again while the stack is still degraded, then is ready; the
    // older read answers between ready and the newer read's answer.
    await crash();
    fixture.replaceCatalog({ deployments: [owner], selectedDeploymentId: owner.id });
    const serving = read();
    fixture.emitPersonal({ ...restarting, step: "starting-host" });
    const readied = read();
    fixture.emitPersonal(ready);
    serving.resolve(back(10));
    await settle();
    readied.resolve(back(11));
    await settle();
    expect(fixture.establish).toHaveBeenCalledTimes(2);
    expect(service.snapshot().deployments[0]?.status).toBe("connected");

    // A Retry pressed during a restart that recovers by itself attaches nothing more.
    await crash();
    const started = Promise.withResolvers<typeof ready>();
    vi.mocked(fixture.ports.personal.start).mockReturnValueOnce(started.promise);
    const retrying = service.retry();
    fixture.replaceCatalog({ deployments: [owner], selectedDeploymentId: owner.id });
    fixture.emitPersonal(ready);
    await settle();
    started.resolve(ready);
    await retrying;
    await settle();
    expect(fixture.establish).toHaveBeenCalledTimes(3);
    expect(service.snapshot().deployments[0]?.status).toBe("connected");
    service.dispose();
  });

  it("lets Cancel win over a local Retry whose restart is still running", async () => {
    const owner = deployment({
      attachmentKey: "owner",
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      onThisComputer: true,
      source: "this-device",
    });
    const ready = { ...readyPersonalStatus, deploymentId: owner.id };
    const fixture = fakePorts({
      deployments: [owner],
      personal: ready,
      selectedDeploymentId: owner.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    const restarting = { ...ready, canStart: true, state: "degraded" as const, step: null };
    fixture.replaceCatalog({
      deployments: [{ ...owner, access: "native", key: "native" }],
      selectedDeploymentId: owner.id,
    });
    fixture.emitPersonal(restarting);
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connecting");

    const started = Promise.withResolvers<typeof ready>();
    vi.mocked(fixture.ports.personal.start).mockReturnValueOnce(started.promise);
    const retrying = service.retry();
    // The restart it asked for is under way: stopping the wait stays on offer.
    fixture.emitPersonal({ ...restarting, canStart: false, state: "starting" });
    await settle();
    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: ["cancel"],
      status: "connecting",
    });
    await service.cancel();
    expect(service.snapshot().deployments[0]?.status).toBe("idle");
    fixture.replaceCatalog({ deployments: [owner], selectedDeploymentId: owner.id });
    fixture.emitPersonal(ready);
    started.resolve(ready);
    await retrying;
    await settle();

    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(service.snapshot().deployments[0]?.status).toBe("idle");
    service.dispose();
  });

  it("attaches a local Host whose first attempt failed once its restart is ready", async () => {
    const owner = deployment({
      attachmentKey: "owner",
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      onThisComputer: true,
      source: "this-device",
    });
    const ready = { ...readyPersonalStatus, deploymentId: owner.id };
    const fixture = fakePorts({
      deployments: [owner],
      personal: ready,
      selectedDeploymentId: owner.id,
    });
    fixture.establish.mockRejectedValueOnce(new HostTransportError("unreachable"));
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("offline");

    // Main never reads the Host as down: it is back under its own key, still degraded.
    fixture.emitPersonal({ ...ready, canStart: true, state: "degraded", step: null });
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connecting");
    fixture.emitPersonal(ready);
    await settle();

    expect(fixture.establish).toHaveBeenCalledTimes(2);
    expect(service.snapshot().deployments[0]?.status).toBe("connected");
    service.dispose();
  });

  it("opens this computer's Host when its supervisor selects it while another read is answered first", async () => {
    const remote = deployment({ lastUsedAt: "2026-08-20T09:00:00.000Z", name: "Server" });
    const local = deployment({
      attachmentKey: "owner",
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      onThisComputer: true,
      source: "this-device",
    });
    const fixture = fakePorts({
      deployments: [remote, local],
      personal: { ...readyPersonalStatus, deploymentId: local.id, state: "starting" },
      selectedDeploymentId: remote.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    expect(fixture.establish).toHaveBeenCalledExactlyOnceWith(remote.id, false);

    // The supervisor selects its Host; that catalog notice's read is answered last.
    const selection = Promise.withResolvers<CatalogProjection>();
    vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(selection.promise);
    fixture.emitCatalog({ deployments: [remote, local], selectedDeploymentId: local.id });
    fixture.emitPersonal({ ...readyPersonalStatus, deploymentId: local.id });
    await settle();
    selection.resolve({
      deployments: [remote, local],
      revision: 1,
      selectedDeploymentId: local.id,
    });
    await settle();

    expect(fixture.establish).toHaveBeenLastCalledWith(local.id, false);
    expect(service.snapshot().deployments[1]?.status).toBe("connected");
    service.dispose();
  });

  it("keeps the newest place list when an older read finishes last", async () => {
    const owner = deployment({
      attachmentKey: "owner",
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      onThisComputer: true,
      source: "this-device",
    });
    const ready = { ...readyPersonalStatus, deploymentId: owner.id };
    const fixture = fakePorts({
      deployments: [owner],
      personal: ready,
      selectedDeploymentId: owner.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connected");

    // Read while the Host was down, answered only after the read that saw it back.
    const stale = Promise.withResolvers<CatalogProjection>();
    vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(stale.promise);
    fixture.emitPersonal({ ...ready, state: "degraded", step: null });
    fixture.emitPersonal(ready);
    await settle();
    stale.resolve({
      deployments: [{ ...owner, access: "native", key: "native" }],
      revision: 2,
      selectedDeploymentId: owner.id,
    });
    await settle();

    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(service.snapshot().deployments[0]).toMatchObject({
      attachmentKey: "owner",
      status: "connected",
    });
    service.dispose();
  });

  it("does not carry a deferred local attachment across a selection change", async () => {
    const local = deployment({
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      name: "This Mac",
      onThisComputer: true,
      source: "this-device",
    });
    const remote = deployment({
      lastUsedAt: "2026-08-20T11:00:00.000Z",
      name: "Server",
    });
    const fixture = fakePorts({
      deployments: [local, remote],
      personal: {
        ...personalStatus,
        canStart: false,
        deploymentId: local.id,
        state: "starting",
        step: "starting-host",
      },
      selectedDeploymentId: local.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    expect(fixture.establish).not.toHaveBeenCalled();

    fixture.emitCatalog({ deployments: [local, remote], selectedDeploymentId: remote.id });
    await settle();

    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(fixture.establish).toHaveBeenLastCalledWith(remote.id, false);

    fixture.emitPersonal({ ...readyPersonalStatus, deploymentId: local.id });
    await settle();

    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(service.snapshot().deployments[1]?.status).toBe("connected");
    service.dispose();
  });

  it("cannot resume a deferred attachment while selection is closing the old session", async () => {
    const local = deployment({
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      onThisComputer: true,
      source: "this-device",
    });
    const remote = deployment({ name: "Server" });
    const fixture = fakePorts({
      deployments: [local, remote],
      personal: {
        ...personalStatus,
        canStart: false,
        deploymentId: local.id,
        state: "starting",
        step: "starting-host",
      },
      selectedDeploymentId: local.id,
    });
    let finishClose: (() => void) | undefined;
    vi.mocked(fixture.ports.hostSession.closeCurrent).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishClose = resolve;
        }),
    );
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();

    const selecting = service.select(remote.id);
    await settle();
    fixture.emitPersonal({ ...readyPersonalStatus, deploymentId: local.id });
    await settle();
    expect(fixture.establish).not.toHaveBeenCalled();

    finishClose?.();
    await selecting;
    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(fixture.establish).toHaveBeenCalledWith(remote.id, true);
    service.dispose();
  });

  it("abandons a deferred local attachment when the current operation is cancelled", async () => {
    const local = deployment({
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      onThisComputer: true,
      source: "this-device",
    });
    const fixture = fakePorts({
      deployments: [local],
      personal: {
        ...personalStatus,
        canStart: false,
        deploymentId: local.id,
        state: "starting",
        step: "starting-host",
      },
      selectedDeploymentId: local.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    expect(fixture.establish).not.toHaveBeenCalled();

    await service.signIn();
    await service.cancel();
    fixture.emitPersonal({ ...readyPersonalStatus, deploymentId: local.id });
    await settle();

    expect(fixture.establish).not.toHaveBeenCalled();
    expect(service.snapshot().deployments[0]?.availableActions).toEqual(["retry"]);
    service.dispose();
  });

  it("keeps a settled Personal startup failure as the row's real status", async () => {
    const local = deployment({
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      name: "This Mac",
      onThisComputer: true,
      source: "this-device",
    });
    const fixture = fakePorts({
      deployments: [local],
      personal: {
        ...personalStatus,
        canStart: false,
        deploymentId: local.id,
        state: "checking",
        step: "checking-computer",
      },
      selectedDeploymentId: local.id,
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();

    fixture.emitPersonal({
      ...personalStatus,
      canStart: false,
      deploymentId: local.id,
      issue: {
        code: "host-unavailable",
        component: "host",
        detail: "The Personal Host could not start.",
        repairAction: "open-diagnostics",
      },
      state: "repair-required",
    });
    await settle();

    expect(fixture.establish).not.toHaveBeenCalled();
    expect(service.snapshot().deployments[0]).toMatchObject({
      failure: null,
      statusInfo: {
        reason: "The Personal Host could not start.",
        status: "attention",
      },
    });
    service.dispose();
  });

  it.each([
    {
      expected: { reason: null, status: "offline" as const },
      personal: {
        ...personalStatus,
        canStart: false,
        state: "stopped" as const,
      },
    },
    {
      expected: { reason: "The Personal Host could not start.", status: "attention" as const },
      personal: {
        ...personalStatus,
        canStart: false,
        issue: {
          code: "host-unavailable" as const,
          component: "host" as const,
          detail: "The Personal Host could not start.",
          repairAction: "open-diagnostics" as const,
        },
        state: "repair-required" as const,
      },
    },
  ])("does not attach a returning local deployment initially in $personal.state", async (test) => {
    const local = deployment({
      kind: "personal",
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      name: "This Mac",
      onThisComputer: true,
      source: "this-device",
    });
    const fixture = fakePorts({
      deployments: [local],
      personal: { ...test.personal, deploymentId: local.id },
      selectedDeploymentId: local.id,
    });
    const service = new DeploymentAccessService(fixture.ports);

    await service.initialize();
    service.networkChanged();
    service.wake();
    await settle();

    expect(fixture.establish).not.toHaveBeenCalled();
    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: [],
      failure: null,
      statusInfo: test.expected,
    });
    service.dispose();
  });

  it("never lets a failed attempt make a deployment unselectable", async () => {
    const target = deployment();
    const fixture = fakePorts({ deployments: [target] });
    fixture.establish.mockRejectedValueOnce(new Error("This connection was refused."));
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await service.select(target.id);
    await settle();

    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: ["retry"],
      failure: { retryable: false },
      status: "offline",
      // The row's own status is the check's, not the failed attempt's.
      statusInfo: { reason: null, status: "checking" },
    });

    // A blocked attempt is still asked again on demand, and selecting the row
    // once more is never refused because of what a past attempt learned.
    await service.retry();
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connected");
    await expect(service.select(target.id)).resolves.toBeUndefined();
    service.dispose();
  });

  it("returns a cancelled attachment to a retryable idle row, not to a false failure", async () => {
    const target = deployment();
    const fixture = fakePorts({ deployments: [target] });
    fixture.establish.mockImplementationOnce(() => new Promise(() => undefined));
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    const selecting = service.select(target.id);
    await settle();
    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: ["cancel"],
      status: "connecting",
    });

    await service.cancel();

    expect(fixture.abandonAuthorization).toHaveBeenCalledWith(target.id);
    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: ["retry"],
      failure: null,
      status: "idle",
    });
    await service.retry();
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connected");
    await selecting;
    service.dispose();
  });

  it("offers both moves while a browser authorization is open, and drops the flow with either", async () => {
    const target = deployment();
    const fixture = fakePorts({ deployments: [target] });
    const authorizing = {
      attachmentKey: target.key!,
      deploymentId: target.id,
      detail: "Complete authorization in your browser.",
      outcome: "authorizing" as const,
    };
    fixture.establish.mockResolvedValueOnce(authorizing);
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await service.select(target.id);
    await settle();

    // Waiting on a person's browser is neither a machine-wait nor a failure:
    // it is the one state where stopping and asking again are both real.
    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: ["retry", "cancel"],
      failure: null,
      status: "authorizing",
    });

    // Retry opens a fresh authorization, which means the dead flow has to go
    // first — establishing short-circuits on one that is still pending.
    fixture.establish.mockResolvedValueOnce(authorizing);
    await service.retry();
    await settle();
    expect(fixture.abandonAuthorization).toHaveBeenCalledWith(target.id);
    expect(fixture.establish).toHaveBeenCalledTimes(2);
    expect(service.snapshot().deployments[0]?.status).toBe("authorizing");

    await service.cancel();
    expect(fixture.abandonAuthorization).toHaveBeenCalledTimes(2);
    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: ["retry"],
      failure: null,
      status: "idle",
    });
    service.dispose();
  });

  it("stops an attempt that has not opened a browser yet, not only one that has", async () => {
    const target = deployment();
    const fixture = fakePorts({ deployments: [target] });
    fixture.establish.mockImplementationOnce(() => new Promise(() => undefined));
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    const selecting = service.select(target.id);
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connecting");

    await service.cancel();

    // An establishment still deciding what to do — resolving a route, waiting
    // on protected storage — would otherwise carry on and open a window after
    // the person already stopped, so every live attempt is abandoned.
    expect(fixture.abandonAuthorization).toHaveBeenCalledWith(target.id);
    await selecting;
    service.dispose();
  });

  it("never abandons a connected row: its live credential is nobody's stale attempt", async () => {
    const target = deployment();
    const fixture = fakePorts({ deployments: [target] });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await service.select(target.id);
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connected");

    await expect(service.cancel()).rejects.toThrow(/cancel/u);
    expect(fixture.abandonAuthorization).not.toHaveBeenCalled();
    service.dispose();
  });

  it("offers sign-in as a retry that re-opens the Host's own sign-in", async () => {
    const target = deployment();
    const fixture = fakePorts({ deployments: [target] });
    fixture.establish.mockResolvedValueOnce({
      attachmentKey: target.key!,
      deploymentId: target.id,
      detail: "Sign in to this server to continue.",
      outcome: "needs-sign-in",
    });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await service.select(target.id);
    await settle();

    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: ["retry"],
      failure: { code: "host-sign-in-required", retryable: true },
      status: "needs-sign-in",
    });
    await expect(service.retry()).resolves.toBeUndefined();
    await settle();
    expect(fixture.establish).toHaveBeenCalledTimes(2);
    expect(service.snapshot().deployments[0]?.status).toBe("connected");
    service.dispose();
  });

  it("forces a selected deployment's rotated attachment key through close and reverify", async () => {
    const target = deployment({ lastUsedAt: "2026-08-20T10:00:00.000Z" });
    const fixture = fakePorts({ deployments: [target], selectedDeploymentId: target.id });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    expect(service.snapshot().deployments[0]?.status).toBe("connected");

    const rotated = { ...target, key: `${target.key!}:2` };
    fixture.emitCatalog({ deployments: [rotated], selectedDeploymentId: rotated.id });
    await settle();

    expect(fixture.ports.hostSession.closeCurrent).toHaveBeenCalled();
    expect(fixture.establish).toHaveBeenCalledTimes(2);
    expect(fixture.establish).toHaveBeenLastCalledWith(target.id, false);
    expect(service.snapshot().deployments[0]?.status).toBe("connected");
    service.dispose();
  });

  it("never opens a deployment nobody has used, however the selection moved", async () => {
    const first = deployment({ lastUsedAt: "2026-08-20T10:00:00.000Z", name: "A" });
    const fresh = deployment({ name: "B" });
    const fixture = fakePorts({ deployments: [first], selectedDeploymentId: first.id });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await settle();
    expect(fixture.establish).toHaveBeenCalledOnce();

    fixture.emitCatalog({ deployments: [first, fresh], selectedDeploymentId: fresh.id });
    await settle();

    expect(fixture.establish).toHaveBeenCalledOnce();
    expect(service.snapshot().deployments[1]).toMatchObject({
      availableActions: ["retry"],
      failure: null,
      status: "idle",
    });
    service.dispose();
  });

  it("keeps a deselected deployment's failure from outliving its attempt", async () => {
    const first = deployment({ name: "A" });
    const second = deployment({ name: "B" });
    const fixture = fakePorts({ deployments: [first, second] });
    fixture.establish.mockRejectedValueOnce(new HostTransportError("unreachable"));
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    await service.select(first.id);
    await settle();
    expect(service.snapshot().deployments[0]?.failure).toMatchObject({ retryable: true });

    await service.select(second.id);
    await settle();

    expect(service.snapshot().deployments[0]).toMatchObject({
      availableActions: ["select"],
      failure: null,
      status: "idle",
    });
    expect(service.snapshot().deployments[1]?.status).toBe("connected");
    service.dispose();
  });

  it("reports a catalog it cannot read instead of freezing on the last good revision", async () => {
    const target = deployment();
    const fixture = fakePorts({ deployments: [target] });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    const before = service.snapshot().revision;

    fixture.readCatalog.mockRejectedValueOnce(
      new Error("The deployment connection catalog on this computer is incompatible or corrupt."),
    );
    fixture.emitCatalog({ deployments: [], selectedDeploymentId: null });
    await settle();

    const snapshot = service.snapshot();
    expect(snapshot.revision).toBeGreaterThan(before);
    expect(snapshot.deployments).toHaveLength(1);
    expect(snapshot.personalSetup).toMatchObject({
      canStart: false,
      issue: {
        detail: "Couldn't load your computers.",
      },
      state: "repair-required",
    });
    await expect(service.createPersonalDeployment()).rejects.toThrow("not available");
    service.dispose();
  });

  it("sets up an Opensteer and connects an address only as signing in allows", async () => {
    const fresh = {
      ...personalStatus,
      canStart: true,
      deploymentId: null,
      state: "stopped" as const,
      step: null,
    };
    const fixture = fakePorts({ personal: fresh });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    // Signed out where an account service exists: nothing is set up and no address is tried.
    await expect(service.createPersonalDeployment()).rejects.toThrow("not available");
    await expect(
      service.connectPrivate({ kind: "address", origin: "https://studio.example.test" }),
    ).rejects.toThrow("not available");
    expect(fixture.ports.personal.start).not.toHaveBeenCalled();
    expect(fixture.ports.direct.connect).not.toHaveBeenCalled();
    fixture.emitAccount(signedInAccount());
    await settle();
    await expect(service.createPersonalDeployment()).resolves.toBeUndefined();
    expect(fixture.ports.personal.start).toHaveBeenCalledOnce();
    // Signed in, an address is still never how a device joins.
    await expect(
      service.connectPrivate({ kind: "address", origin: "https://studio.example.test" }),
    ).rejects.toThrow("not available");
    service.dispose();
  });

  it("starts a setup again that failed before its Deployment was listed, and only then", async () => {
    const failed = {
      ...personalStatus,
      canStart: true,
      deploymentId: createId("deployment"),
      issue: {
        code: "database-unavailable" as const,
        component: "postgresql" as const,
        detail: "Another app is using port 5432. Quit it, then try again.",
        repairAction: "restart-opensteer" as const,
      },
      state: "repair-required" as const,
      step: null,
    };
    const fixture = fakePorts({ accountFree: true, personal: failed });
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    // Nothing is listed to retry through, so setting up again is the way on.
    await expect(service.createPersonalDeployment()).resolves.toBeUndefined();
    expect(fixture.ports.personal.start).toHaveBeenCalledOnce();
    service.dispose();

    const listed = fakePorts({
      accountFree: true,
      deployments: [deployment({ id: failed.deploymentId, onThisComputer: true })],
      personal: failed,
    });
    const listedService = new DeploymentAccessService(listed.ports);
    await listedService.initialize();
    await expect(listedService.createPersonalDeployment()).rejects.toThrow("not available");
    expect(listed.ports.personal.start).not.toHaveBeenCalled();
    listedService.dispose();
  });

  it("finishes an activating Account link instead of refusing the affordance it advertises", async () => {
    const fixture = fakePorts();
    const activating = {
      account: null,
      deploymentId: readyPersonalStatus.deploymentId,
      displayName: "This computer",
      status: "activating" as const,
      unlinkStep: null,
    };
    fixture.personalAccountStatus.mockResolvedValue(activating);
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();
    fixture.emitPersonal(readyPersonalStatus);
    await settle();

    await expect(service.linkPersonal()).resolves.toBeUndefined();
    expect(fixture.ports.personalAccount.link).toHaveBeenCalledOnce();
    service.dispose();
  });

  it("classifies every effect-port failure at its seam", () => {
    const ports: readonly DeploymentAccessPort[] = ["catalog", "directory"];
    for (const port of ports) {
      expect(classifyPortFailure(port, new HostTransportError("unreachable")).classification).toBe(
        "transient",
      );
      expect(classifyPortFailure(port, new Error("Authority changed.")).classification).toBe(
        "blocked",
      );
      expect(classifyPortFailure(port, new Error("Authority changed.")).code).toMatch(
        /^[a-z0-9-]+$/u,
      );
    }
  });

  it.each([
    {
      error: new ClientOperationError("PRIVATE discovery detail", "blocked", {
        reason: "rejected",
        provenance: "host",
      }),
      code: "directory-rejected",
      retryable: false,
    },
    {
      error: new ClientOperationError("PRIVATE network detail", "transient"),
      code: "directory-unexpected",
      retryable: true,
    },
  ])("reports $code as a failed account read", async ({ error, code, retryable }) => {
    const fixture = fakePorts();
    fixture.currentState.mockResolvedValueOnce(signedInAccount());
    vi.mocked(fixture.ports.directory.syncAccountDeployments).mockRejectedValueOnce(error);
    const service = new DeploymentAccessService(fixture.ports);

    await service.initialize();
    await settle();

    expect(service.snapshot().directoryFailure).toEqual({
      code,
      detail: "Couldn't load your account.",
      retryable,
    });
    service.dispose();
  });

  it("carries directory entries it could not verify, with the reason, into the snapshot", async () => {
    const unreachable = [
      {
        deploymentId: createId("deployment"),
        name: "Studio Mac",
        reason: "host-unavailable" as const,
      },
    ];
    const fixture = fakePorts({ directoryUnavailable: unreachable });
    vi.spyOn(fixture.ports.account, "currentState").mockResolvedValueOnce(signedInAccount());
    // Nothing in the catalog moved: the unreachable list is the only news, and
    // it still has to reach the renderer.
    vi.mocked(fixture.ports.directory.syncAccountDeployments).mockResolvedValueOnce({
      changed: false,
      destination: null,
      owned: [],
      unavailable: unreachable,
    });
    const service = new DeploymentAccessService(fixture.ports);

    await service.initialize();
    await settle();

    const snapshot = service.snapshot();
    expect(snapshot.unavailable).toEqual(unreachable);
    expect(Object.isFrozen(snapshot.unavailable)).toBe(true);
    expect(Object.isFrozen(snapshot.unavailable[0])).toBe(true);
    expect(snapshot.deployments).toHaveLength(0);
    service.dispose();
  });

  it("drops unreachable directory entries when the Account signs out", async () => {
    const unreachable = [
      {
        deploymentId: createId("deployment"),
        name: "Studio Mac",
        reason: "identity-mismatch" as const,
      },
    ];
    const fixture = fakePorts({ directoryUnavailable: unreachable });
    vi.spyOn(fixture.ports.account, "currentState").mockResolvedValueOnce(signedInAccount());
    const service = new DeploymentAccessService(fixture.ports);

    await service.initialize();
    await settle();
    expect(service.snapshot().unavailable).toEqual(unreachable);

    fixture.signOut.mockResolvedValueOnce({
      account: { available: true, detail: null, identity: null, status: "signed-out" },
      schemaVersion: 2,
    });
    await service.signOut();

    expect(service.snapshot().unavailable).toEqual([]);
    service.dispose();
  });

  it("keeps Account sign-in available and fails Personal creation closed when bootstrap storage fails", async () => {
    const failedPersonal = {
      ...personalStatus,
      canStart: true,
      issue: {
        code: "directory-invalid" as const,
        component: "desktop" as const,
        detail: "Personal deployment manifest is incompatible or corrupt.",
        repairAction: "restore-permissions" as const,
      },
      state: "repair-required" as const,
    };
    const fixture = fakePorts({ personal: failedPersonal });
    fixture.readCatalog.mockRejectedValueOnce(
      new Error("Personal deployment manifest is incompatible or corrupt."),
    );
    const service = new DeploymentAccessService(fixture.ports);

    await service.initialize();

    expect(service.snapshot()).toMatchObject({
      account: { available: true, status: "signed-out" },
      deployments: [],
      personalSetup: {
        issue: { detail: "Couldn't load your computers." },
        state: "repair-required",
      },
    });
    expect(service.snapshot().account.available).toBe(true);
    expect(service.snapshot().personalSetup?.canStart).toBe(false);
    service.dispose();
  });

  it("preserves configured Account capability when the credential cache cannot load", async () => {
    const fixture = fakePorts();
    fixture.currentState.mockRejectedValueOnce(new Error("Credential cache is corrupt."));
    const service = new DeploymentAccessService(fixture.ports);

    await service.initialize();

    expect(service.snapshot().account).toMatchObject({
      available: true,
      detail: "Couldn't load your account sign-in.",
      status: "error",
    });
    expect(service.snapshot().account.available).toBe(true);
    service.dispose();
  });

  it("refreshes the Account-link projection when a newly created Personal Host becomes ready", async () => {
    const fixture = fakePorts();
    const service = new DeploymentAccessService(fixture.ports);
    await service.initialize();

    expect(service.snapshot().personalAccountLink.status).toBe("unavailable");
    fixture.personalAccountStatus.mockResolvedValueOnce({
      account: null,
      deploymentId: readyPersonalStatus.deploymentId,
      displayName: "This computer",
      status: "unlinked",
      unlinkStep: null,
    });
    fixture.emitPersonal(readyPersonalStatus);
    await settle();

    expect(fixture.personalAccountStatus).toHaveBeenCalledTimes(2);
    expect(service.snapshot().personalAccountLink).toMatchObject({
      deploymentId: readyPersonalStatus.deploymentId,
      status: "unlinked",
    });
    service.dispose();
  });

  describe("one foreground operation at a time", () => {
    const unlinked = {
      account: null,
      deploymentId: readyPersonalStatus.deploymentId,
      displayName: "This computer",
      status: "unlinked" as const,
      unlinkStep: null,
    };
    /** This Mac's Home is set up and reported ready, while its setup is still finishing. */
    async function settingUp() {
      const fixture = fakePorts({ accountFree: true });
      const started = deferred<typeof readyPersonalStatus>();
      vi.mocked(fixture.ports.personal.start).mockReturnValueOnce(started.promise);
      fixture.personalAccountStatus.mockResolvedValue(unlinked);
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      const creating = service.createPersonalDeployment();
      await settle();
      // The supervisor says ready before its start has finished its last steps.
      fixture.emitPersonal(readyPersonalStatus);
      await settle();
      return { creating, fixture, service, started };
    }

    it("lets a link asked while this Mac is still being set up wait its turn, then run as its own outcome", async () => {
      const { creating, fixture, service, started } = await settingUp();
      const linking = service.linkPersonal();
      await settle();
      expect(fixture.ports.personalAccount.link).not.toHaveBeenCalled();
      started.resolve(readyPersonalStatus);
      await creating;
      await expect(linking).resolves.toBeUndefined();
      expect(fixture.ports.personalAccount.link).toHaveBeenCalledTimes(1);
      service.dispose();
    });

    it("lets a second ask for the link that is running adopt its outcome, in either order of callers", async () => {
      const { creating, fixture, service, started } = await settingUp();
      started.resolve(readyPersonalStatus);
      await creating;
      const link = deferred<typeof unlinked>();
      vi.mocked(fixture.ports.personalAccount.link).mockReturnValueOnce(link.promise as never);
      const first = service.linkPersonal();
      await settle();
      const second = service.linkPersonal();
      link.resolve({ ...unlinked, status: "linked" } as never);
      await expect(first).resolves.toBeUndefined();
      await expect(second).resolves.toBeUndefined();
      expect(fixture.ports.personalAccount.link).toHaveBeenCalledTimes(1);
      service.dispose();
    });

    it("refuses a turn that never comes in a plain sentence, never as already running", async () => {
      const { fixture, service } = await settingUp();
      vi.useFakeTimers();
      try {
        const linking = service.linkPersonal();
        const refused = expect(linking).rejects.toEqual(
          new DeploymentAccessRefusal(
            "Opensteer is still finishing another change on this Mac. Try again in a moment.",
          ),
        );
        fixture.clock.now += 2 * 60_000;
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        await refused;
        // Refused on purpose, with the words a person reads, not as a fault.
        expect(await linking.catch((error: unknown) => error)).toBeInstanceOf(
          DeploymentAccessRefusal,
        );
        expect(fixture.ports.personalAccount.link).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        service.dispose();
      }
    });
  });

  describe("signing in when this Mac's keychain refuses Opensteer", () => {
    const keychainRefused: DesktopAccountAuthState = {
      account: {
        available: false,
        detail:
          "macOS Keychain is not accepting protected storage. In Keychain Access, lock and unlock the login keychain, then try again.",
        identity: null,
        status: "error",
      },
      schemaVersion: 2,
    };

    it("lets the person try again, which reads the keychain afresh through the account's own sign-in", async () => {
      const fixture = fakePorts();
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      fixture.emitAccount(keychainRefused);
      await settle();
      await service.signIn();
      expect(fixture.beginSignIn).toHaveBeenCalledOnce();
      service.dispose();
    });

    it("asks no process that was refused: every way to try again opens the app again", async () => {
      const own = deployment({ name: "This Mac", onThisComputer: true });
      // A Home at its own address needs its saved sign-in, and nothing here starts it.
      const native = deployment({ name: "Studio" });
      for (const selected of [own, native]) {
        const askKeychainAgain = vi.fn(async () => undefined);
        const fixture = fakePorts({
          deployments: [own, native],
          personal: { ...personalStatus, deploymentId: own.id, state: "repair-required" },
          selectedDeploymentId: selected.id,
        });
        const service = new DeploymentAccessService(
          { ...fixture.ports, askKeychainAgain },
          fixture.options,
        );
        await service.initialize();
        fixture.emitAccount(keychainRefused);
        await settle();

        await service.signIn();
        await service.retry();
        await service.createPersonalDeployment();
        // Failure mode: "Try again" repeats a refusal Electron keeps until the process ends.
        expect(askKeychainAgain).toHaveBeenCalledTimes(3);
        expect(fixture.beginSignIn).not.toHaveBeenCalled();
        expect(fixture.ports.personal.start).not.toHaveBeenCalled();
        service.dispose();
      }
    });

    it("opens no browser when the saved sign-in is simply back", async () => {
      const fixture = fakePorts();
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      fixture.emitAccount(keychainRefused);
      await settle();
      vi.spyOn(fixture.ports.account, "currentState").mockResolvedValue(signedInAccount());
      await service.signIn();
      expect(fixture.beginSignIn).not.toHaveBeenCalled();
      service.dispose();
    });

    it("still refuses a build with no account to sign in to", async () => {
      const fixture = fakePorts();
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      fixture.emitAccount({
        account: {
          available: false,
          detail: "Opensteer account sign-in isn't available yet.",
          identity: null,
          status: "signed-out",
        },
        schemaVersion: 2,
      });
      await settle();
      await expect(service.signIn()).rejects.toThrow("not available now: signIn");
      expect(fixture.beginSignIn).not.toHaveBeenCalled();
      service.dispose();
    });
  });

  /*
   * Whether two asks are the same is what they ask for, not what kind of change they are. The
   * same ask twice runs once and both hear its outcome; the same kind for another target waits
   * its turn and runs for its own target, never adopting the first one's result.
   */
  describe("the same request, by what it asks for", () => {
    const origin = (name: string) => `https://${name}.example.test`;

    async function listing(
      deployments: CatalogProjection["deployments"],
      signedIn = false,
      accountFree = false,
    ) {
      const fixture = fakePorts({ accountFree, deployments });
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      if (signedIn) {
        fixture.emitAccount(signedInAccount());
        await settle();
      }
      return { fixture, service };
    }

    /** Holds the port's next answers until each is released, in the order they were asked. */
    function held<T>(
      port: { mockImplementationOnce(fn: () => Promise<T>): unknown },
      count: number,
    ) {
      const gates = Array.from({ length: count }, () => deferred<T>());
      for (const gate of gates) port.mockImplementationOnce(() => gate.promise);
      return gates;
    }

    it("adds a route for each Home asked, in order, when two different ones are asked at once", async () => {
      const a = deployment({ name: "A" });
      const b = deployment({ name: "B" });
      const { fixture, service } = await listing([a, b]);
      const addRoute = vi.mocked(fixture.ports.direct.addRoute);
      const catalog = await fixture.ports.catalog.read();
      const [first, second] = held(addRoute, 2);
      const forA = service.addDirect({ deploymentId: a.id as never, origin: origin("a") });
      const forB = service.addDirect({ deploymentId: b.id as never, origin: origin("b") });
      await settle();
      expect(addRoute.mock.calls.map(([input]) => input.deploymentId)).toEqual([a.id]);
      first!.resolve(catalog);
      await expect(forA).resolves.toBeUndefined();
      await settle();
      expect(addRoute.mock.calls.map(([input]) => input.deploymentId)).toEqual([a.id, b.id]);
      second!.resolve(catalog);
      await expect(forB).resolves.toBeUndefined();
      service.dispose();
    });

    it("adds one route when the same one is asked twice, and both callers hear it", async () => {
      const a = deployment({ name: "A" });
      const { fixture, service } = await listing([a]);
      const addRoute = vi.mocked(fixture.ports.direct.addRoute);
      const [only] = held(addRoute, 1);
      const input = { deploymentId: a.id as never, origin: origin("a") };
      const one = service.addDirect(input);
      const two = service.addDirect({ ...input });
      await settle();
      only!.reject(new Error("That address didn't answer."));
      await expect(one).rejects.toThrow("That address didn't answer.");
      await expect(two).rejects.toThrow("That address didn't answer.");
      expect(addRoute).toHaveBeenCalledTimes(1);
      service.dispose();
    });

    it("connects each address asked, in order, and the same address once", async () => {
      // Addresses are entered only in a development build with no account service.
      const { fixture, service } = await listing([], false, true);
      const connect = vi.mocked(fixture.ports.direct.connect);
      const catalog = await fixture.ports.catalog.read();
      const [first, second] = held(connect, 2);
      const a = service.connectPrivate({ kind: "address", origin: origin("a") });
      const aAgain = service.connectPrivate({ kind: "address", origin: origin("a") });
      const b = service.connectPrivate({ kind: "address", origin: origin("b") });
      await settle();
      expect(connect.mock.calls.map(([input]) => input.origin)).toEqual([origin("a")]);
      first!.resolve(catalog);
      await expect(a).resolves.toBeUndefined();
      await expect(aAgain).resolves.toBeUndefined();
      await settle();
      expect(connect.mock.calls.map(([input]) => input.origin)).toEqual([origin("a"), origin("b")]);
      second!.resolve(catalog);
      await expect(b).resolves.toBeUndefined();
      service.dispose();
    });

    it("opens a Home after a route added for another, never taking that route's outcome as its own", async () => {
      const a = deployment({ name: "A" });
      const b = deployment({ name: "B" });
      const { fixture, service } = await listing([a, b]);
      const addRoute = vi.mocked(fixture.ports.direct.addRoute);
      const catalog = await fixture.ports.catalog.read();
      const [route] = held(addRoute, 1);
      const adding = service.addDirect({ deploymentId: a.id as never, origin: origin("a") });
      const opening = service.select(b.id);
      await settle();
      expect(fixture.select).not.toHaveBeenCalled();
      route!.resolve(catalog);
      await adding;
      await expect(opening).resolves.toBeUndefined();
      expect(fixture.select).toHaveBeenCalledExactlyOnceWith(b.id);
      service.dispose();
    });
  });

  describe("what the place list can claim", () => {
    const otherMac = (connect: { readonly livenessExpiresAt: string | null } | null) =>
      deployment({
        connect,
        kind: "personal",
        name: "Studio Mac",
        source: "account",
      });
    const liveLease = "2026-10-20T20:01:30.000Z";

    it("hides Account places while signed out, and shows them again on sign-in without re-adding them", async () => {
      const server = deployment({ name: "Studio server", source: "account" });
      const added = deployment({ name: "Lab server" });
      const fixture = fakePorts({ deployments: [server, added] });
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      expect(service.snapshot().deployments.map(({ name }) => name)).toEqual(["Lab server"]);
      fixture.emitAccount(signedInAccount());
      await settle();
      expect(service.snapshot().deployments.map(({ name }) => name)).toEqual([
        "Studio server",
        "Lab server",
      ]);
      fixture.emitAccount(expiredAccount());
      await settle();
      expect(service.snapshot().deployments.map(({ name }) => name)).toEqual(["Lab server"]);
      service.dispose();
    });

    const accountB = {
      issuer: testAccount.issuer,
      subject: "acct_0192f4a1-2222-4000-8000-000000000002",
    };
    /** The person presses Sign in here, and the browser comes back signed in as `who`. */
    async function signInHere(
      fixture: ReturnType<typeof fakePorts>,
      service: DeploymentAccessService,
      who: { readonly issuer: string; readonly subject: string } = testAccount,
    ) {
      await service.signIn();
      fixture.emitAccount(signedInAccount(who));
      await settle();
    }

    it("opens the one Home an account has, after a sign-in the person started, never on a token refresh", async () => {
      const server = otherMac({ livenessExpiresAt: liveLease });
      const fixture = fakePorts({ deployments: [server] });
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      expect(fixture.select).not.toHaveBeenCalled();

      await signInHere(fixture, service);
      expect(fixture.select).toHaveBeenCalledExactlyOnceWith(server.id);
      fixture.emitAccount(signedInAccount(testAccount));
      await settle();
      expect(fixture.select).toHaveBeenCalledTimes(1);
      service.dispose();
    });

    it("opens an account's one Cloud Computer after the sign-in once it answers, and not when it does not", async () => {
      for (const outcome of ["reachable", "unreachable"] as const) {
        const cloud = deployment({
          name: "Cloud Computer",
          source: "account",
        });
        const fixture = fakePorts({ deployments: [cloud] });
        fixture.probe.mockResolvedValue(outcome);
        const service = new DeploymentAccessService(fixture.ports, fixture.options);
        await service.initialize();
        await signInHere(fixture, service);
        await settle();
        expect(fixture.probe).toHaveBeenCalledWith(cloud.id, expect.anything());
        if (outcome === "reachable")
          expect(fixture.select).toHaveBeenCalledExactlyOnceWith(cloud.id);
        else expect(fixture.select).not.toHaveBeenCalled();
        service.dispose();
      }
    });

    it("opens nothing for a sign-in this Mac didn't start, or a re-authorisation", async () => {
      const server = otherMac({ livenessExpiresAt: liveLease });
      const restored = fakePorts({ deployments: [server] });
      const quiet = new DeploymentAccessService(restored.ports, restored.options);
      await quiet.initialize();
      restored.emitAccount(signedInAccount(testAccount));
      await settle();
      expect(restored.select).not.toHaveBeenCalled();
      // Confirming it's still them passes through authorizing and back: still not a sign-in.
      await quiet.reauthorize();
      restored.emitAccount({
        account: { available: true, detail: null, identity: null, status: "authorizing" },
        schemaVersion: 2,
      });
      restored.emitAccount(signedInAccount(testAccount));
      await settle();
      expect(restored.select).not.toHaveBeenCalled();
      quiet.dispose();
    });

    it("leaves several Homes, or one beside a place of this Mac's own, as a list to choose from", async () => {
      const studio = otherMac({ livenessExpiresAt: liveLease });
      const lab = otherMac({ livenessExpiresAt: liveLease });
      const two = fakePorts({ deployments: [studio, lab] });
      const listed = new DeploymentAccessService(two.ports, two.options);
      await listed.initialize();
      await signInHere(two, listed);
      expect(two.select).not.toHaveBeenCalled();
      listed.dispose();

      const added = deployment({ name: "Added by hand" });
      const beside = fakePorts({ deployments: [studio, added] });
      const mixed = new DeploymentAccessService(beside.ports, beside.options);
      await mixed.initialize();
      await signInHere(beside, mixed);
      expect(beside.select).not.toHaveBeenCalled();
      mixed.dispose();
    });

    it("never opens a Home this Mac remembers from another account, read or not", async () => {
      const ofA = { ...otherMac({ livenessExpiresAt: liveLease }), accountOwner: testAccount };
      // The read fails: the remembered Home of A is all there is to see.
      const failing = fakePorts({ deployments: [ofA], joined: [ofA.id] });
      vi.mocked(failing.ports.directory.syncAccountDeployments).mockRejectedValue(
        new Error("The Account did not answer."),
      );
      const failed = new DeploymentAccessService(failing.ports, failing.options);
      await failed.initialize();
      await signInHere(failing, failed, accountB);
      expect(failing.select).not.toHaveBeenCalled();
      failed.dispose();

      // The read succeeds and still lists only A's Home, which this Mac joined.
      const reading = fakePorts({ deployments: [ofA], joined: [ofA.id] });
      const read = new DeploymentAccessService(reading.ports, reading.options);
      await read.initialize();
      await signInHere(reading, read, accountB);
      expect(reading.select).not.toHaveBeenCalled();
      read.dispose();
    });

    it("opens nothing when the person signs out, or another account signs in, while the read is out", async () => {
      for (const next of ["signed-out", "account B"] as const) {
        const home = otherMac({ livenessExpiresAt: liveLease });
        const fixture = fakePorts({ deployments: [home] });
        const sync = deferred<{
          changed: boolean;
          destination: null;
          owned: [];
          unavailable: [];
        }>();
        vi.mocked(fixture.ports.directory.syncAccountDeployments).mockReturnValueOnce(sync.promise);
        const service = new DeploymentAccessService(fixture.ports, fixture.options);
        await service.initialize();
        await signInHere(fixture, service);
        fixture.emitAccount(
          next === "signed-out"
            ? {
                account: { available: true, detail: null, identity: null, status: "signed-out" },
                schemaVersion: 2,
              }
            : signedInAccount(accountB),
        );
        await settle();
        sync.resolve({ changed: true, destination: null, owned: [], unavailable: [] });
        await settle();
        expect(fixture.select, next).not.toHaveBeenCalled();
        service.dispose();
      }
    });

    it("shows the list when a catalog reload is still on its way with a second Home", async () => {
      const first = otherMac({ livenessExpiresAt: liveLease });
      const second = otherMac({ livenessExpiresAt: liveLease });
      const fixture = fakePorts({ deployments: [first] });
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      const stale = deferred<CatalogProjection>();
      const fresh = deferred<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read)
        .mockReturnValueOnce(stale.promise)
        .mockReturnValueOnce(fresh.promise);
      await service.signIn();
      fixture.emitAccount(signedInAccount(testAccount));
      await settle();
      // While the read's own catalog read is out, a write with a second Home starts another.
      fixture.emitCatalog({ deployments: [first, second], selectedDeploymentId: null });
      await settle();
      // The older read answers first, with one Home, and is superseded; the newer is still out.
      stale.resolve({ deployments: [first], revision: 2, selectedDeploymentId: null });
      await settle();
      expect(fixture.select).not.toHaveBeenCalled();
      fresh.resolve({ deployments: [first, second], revision: 3, selectedDeploymentId: null });
      await settle();
      expect(fixture.select).not.toHaveBeenCalled();
      expect(service.snapshot().deployments).toHaveLength(2);
      service.dispose();
    });

    it("keeps an Account place this Mac joined listed and openable after the sign-in ends, until the Mac leaves it", async () => {
      const mac = otherMac({ livenessExpiresAt: liveLease });
      const other = deployment({ name: "Studio server", source: "account" });
      const fixture = fakePorts({ deployments: [mac, other], joined: [mac.id] });
      fixture.currentState.mockResolvedValueOnce(expiredAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      expect(service.snapshot().deployments.map(({ name }) => name)).toEqual(["Studio Mac"]);
      expect(service.snapshot().deployments[0]?.statusInfo.label).toBe("Sign in again");
      await service.select(mac.id);
      expect(fixture.select).toHaveBeenCalledWith(mac.id);
      expect(fixture.establish).not.toHaveBeenCalled();

      fixture.emitCatalog({ deployments: [mac, other], selectedDeploymentId: null });
      fixture.emitJoined([]);
      await settle();
      expect(service.snapshot().deployments).toEqual([]);
      service.dispose();
    });

    it("never lets startup's read of what this Mac joined undo a newer one", async () => {
      const mac = otherMac({ livenessExpiresAt: liveLease });
      const fixture = fakePorts({ deployments: [mac] });
      const catalog = deferred<CatalogProjection>();
      vi.mocked(fixture.ports.catalog.read).mockReturnValueOnce(catalog.promise);
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      const initialized = service.initialize();
      await settle();
      fixture.emitJoined([mac.id]);
      await settle();
      catalog.resolve({ deployments: [mac], revision: 1, selectedDeploymentId: null });
      await initialized;

      expect(service.snapshot().deployments.map(({ name }) => name)).toEqual(["Studio Mac"]);
      service.dispose();
    });

    it("won't offer to start an Opensteer until it can read what this Mac joined", async () => {
      const fixture = fakePorts();
      vi.spyOn(fixture.ports.devices, "joinedDeploymentIds").mockRejectedValueOnce(
        new Error("This Mac's device membership file is incompatible or corrupt."),
      );
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      expect(service.snapshot().personalSetup).toMatchObject({
        canStart: false,
        state: "repair-required",
      });

      fixture.emitJoined([]);
      await settle();
      expect(service.snapshot().personalSetup).toMatchObject({ canStart: true, state: "stopped" });
      service.dispose();
    });

    it("refuses to open an Account place it is not showing", async () => {
      const server = deployment({ name: "Studio server", source: "account" });
      const fixture = fakePorts({ deployments: [server] });
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      await expect(service.select(server.id)).rejects.toThrow(/not available/u);
      expect(fixture.select).not.toHaveBeenCalled();
      service.dispose();
    });

    it("keeps the Account place a person is in, asks them to sign in again, and does not reopen it on its own", async () => {
      const mac = otherMac({ livenessExpiresAt: liveLease });
      const fixture = fakePorts({
        deployments: [{ ...mac, lastUsedAt: "2026-10-19T10:00:00.000Z" }],
        selectedDeploymentId: mac.id,
      });
      fixture.currentState.mockResolvedValueOnce(expiredAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      await settle();

      const [row] = service.snapshot().deployments;
      expect(row?.id).toBe(mac.id);
      expect(row?.statusInfo).toEqual({
        label: "Sign in again",
        reason: "Sign in again to keep using Studio Mac.",
        status: "attention",
      });
      expect(fixture.establish).not.toHaveBeenCalled();
      service.dispose();
    });

    it("reopens a Cloud Computer the person is in without the Account: it signs in at its own address", async () => {
      const cloud = deployment({
        name: "Cloud Computer",
        source: "account",
      });
      const fixture = fakePorts({
        deployments: [{ ...cloud, lastUsedAt: "2026-10-19T10:00:00.000Z" }],
        selectedDeploymentId: cloud.id,
      });
      fixture.currentState.mockResolvedValueOnce(expiredAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      await settle();

      expect(fixture.establish).toHaveBeenCalledExactlyOnceWith(cloud.id, false);
      service.dispose();
    });

    it("re-reads the place list when a different Account signs in, never when a token is merely refreshed", async () => {
      const fixture = fakePorts();
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      const account = signedInAccount();

      fixture.emitAccount(account);
      await settle();
      fixture.emitAccount(account);
      fixture.emitAccount({ ...account });
      await settle();
      expect(fixture.ports.directory.syncAccountDeployments).toHaveBeenCalledTimes(1);

      fixture.emitAccount(signedInAccount());
      await settle();
      expect(fixture.ports.directory.syncAccountDeployments).toHaveBeenCalledTimes(2);
      service.dispose();
    });

    it("says Checking while an old list is being re-read, then what the fresh list says", async () => {
      const fixture = fakePorts({ deployments: [otherMac({ livenessExpiresAt: liveLease })] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      fixture.clock.now += 5 * 60_000;
      const sync = deferred<{ changed: boolean; destination: null; owned: []; unavailable: [] }>();
      vi.mocked(fixture.ports.directory.syncAccountDeployments).mockReturnValueOnce(sync.promise);

      const check = service.checkDeployments();
      expect(service.snapshot().deployments[0]?.statusInfo).toEqual({
        reason: null,
        status: "checking",
      });
      fixture.clock.now = Date.parse("2026-10-20T20:00:30.000Z") + 5 * 60_000;
      vi.mocked(fixture.ports.catalog.read).mockResolvedValueOnce({
        deployments: [otherMac({ livenessExpiresAt: "2026-10-20T20:06:30.000Z" })],
        revision: 9,
        selectedDeploymentId: null,
      });
      sync.resolve({ changed: true, destination: null, owned: [], unavailable: [] });
      await check;
      expect(service.snapshot().deployments[0]?.statusInfo).toEqual({
        reason: null,
        status: "ready",
      });
      service.dispose();
    });

    it("does not renew an old verdict after an ambient refresh that did not run successfully", async () => {
      const fixture = fakePorts({ deployments: [otherMac({ livenessExpiresAt: liveLease })] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      fixture.clock.now += 30_000;
      vi.mocked(fixture.ports.directory.syncAccountDeployments).mockResolvedValueOnce({
        changed: false,
        destination: null,
        owned: [],
        unavailable: [],
      });

      service.wake();
      await settle();
      expect(fixture.ports.directory.syncAccountDeployments).toHaveBeenLastCalledWith(
        "ambient",
        "wake",
      );
      expect(service.snapshot().deployments[0]?.statusInfo.status).toBe("ready");
      fixture.clock.now += 30_000;
      expect(service.snapshot().deployments[0]?.statusInfo).toEqual({
        reason: null,
        status: "checking",
      });
      service.dispose();
    });

    it("keeps a failed check visible after an ambient refresh that did not run successfully", async () => {
      const fixture = fakePorts({ deployments: [otherMac({ livenessExpiresAt: liveLease })] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      fixture.clock.now += 60_000;
      vi.mocked(fixture.ports.directory.syncAccountDeployments).mockRejectedValueOnce(
        new HostTransportError("unreachable"),
      );
      await service.checkDeployments();
      const failure = service.snapshot().directoryFailure;
      expect(failure?.retryable).toBe(true);
      vi.mocked(fixture.ports.directory.syncAccountDeployments).mockResolvedValueOnce({
        changed: false,
        destination: null,
        owned: [],
        unavailable: [],
      });

      service.networkChanged();
      await settle();
      expect(fixture.ports.directory.syncAccountDeployments).toHaveBeenLastCalledWith(
        "ambient",
        "network",
      );
      expect(service.snapshot().directoryFailure).toEqual(failure);
      expect(service.snapshot().deployments[0]?.statusInfo).toMatchObject({
        label: "Couldn’t check",
        status: "attention",
      });
      service.dispose();
    });

    it("expires a slow sync's verdict one minute after the read started, with the check floor counted from completion", async () => {
      const fixture = fakePorts({ deployments: [otherMac({ livenessExpiresAt: liveLease })] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const readAt = fixture.clock.now;
      vi.mocked(fixture.ports.directory.syncAccountDeployments).mockImplementationOnce(async () => {
        fixture.clock.now += 20_000;
        return { changed: true, destination: null, owned: [], unavailable: [] };
      });
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      await service.checkDeployments();
      fixture.clock.now += 4_999;
      await service.checkDeployments();
      expect(fixture.ports.directory.syncAccountDeployments).toHaveBeenCalledTimes(1);
      fixture.clock.now = readAt + 59_999;
      expect(service.snapshot().deployments[0]?.statusInfo.status).toBe("ready");
      fixture.clock.now += 1;
      expect(service.snapshot().deployments[0]?.statusInfo).toEqual({
        reason: null,
        status: "checking",
      });
      service.dispose();
    });

    it("never calls a computer offline because its sign-in lease went unread", async () => {
      const fixture = fakePorts({ deployments: [otherMac({ livenessExpiresAt: liveLease })] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      // Days later, with nothing re-read since, the old lease has long lapsed.
      fixture.clock.now += 3 * 24 * 60 * 60_000;
      expect(service.snapshot().deployments[0]?.statusInfo.status).not.toBe("offline");
      service.dispose();
    });

    it("says it could not check, not that a computer is offline, when the list cannot be re-read", async () => {
      const fixture = fakePorts({ deployments: [otherMac({ livenessExpiresAt: liveLease })] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      fixture.clock.now += 5 * 60_000;
      vi.mocked(fixture.ports.directory.syncAccountDeployments).mockRejectedValueOnce(
        Object.assign(new HostTransportError("unreachable")),
      );

      await service.checkDeployments();
      expect(service.snapshot().deployments[0]?.statusInfo).toMatchObject({
        label: "Couldn’t check",
        status: "attention",
      });
      expect(service.snapshot().directoryFailure?.retryable).toBe(true);
      service.dispose();
    });

    it("lets an old unreachable verdict lapse, so a recovered place is never stuck behind it", async () => {
      const server = deployment({ name: "Studio server", source: "account" });
      const unreachable = [
        {
          deploymentId: server.id,
          name: "Studio server",
          reason: "host-unavailable" as const,
        },
      ];
      const fixture = fakePorts({ deployments: [server], directoryUnavailable: unreachable });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      expect(service.snapshot().deployments[0]?.statusInfo.status).toBe("offline");

      fixture.clock.now += 5 * 60_000;
      vi.mocked(fixture.ports.directory.syncAccountDeployments).mockRejectedValueOnce(
        new HostTransportError("unreachable"),
      );
      await service.checkDeployments();
      expect(service.snapshot().deployments[0]?.statusInfo).toMatchObject({
        label: "Couldn’t check",
        status: "attention",
      });
      expect(service.snapshot().deployments[0]?.availableActions).toEqual(["select"]);
      service.dispose();
    });

    it("does not ask a failing Account again on every click", async () => {
      const fixture = fakePorts({ deployments: [otherMac({ livenessExpiresAt: liveLease })] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      fixture.clock.now += 5 * 60_000;
      vi.mocked(fixture.ports.directory.syncAccountDeployments)
        .mockClear()
        .mockRejectedValue(Object.assign(new Error("Too many requests"), { status: 429 }));

      await service.checkDeployments();
      await service.checkDeployments();
      await service.checkDeployments();
      expect(fixture.ports.directory.syncAccountDeployments).toHaveBeenCalledTimes(1);
      fixture.clock.now += 6_000;
      await service.checkDeployments();
      expect(fixture.ports.directory.syncAccountDeployments).toHaveBeenCalledTimes(2);
      service.dispose();
    });

    it("keeps a sleeping computer listed, explained and not openable until it wakes", async () => {
      const asleep = otherMac({ livenessExpiresAt: "2026-10-20T19:58:00.000Z" });
      const fixture = fakePorts({ deployments: [asleep] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      const [sleeping] = service.snapshot().deployments;
      expect(sleeping?.statusInfo).toEqual({
        reason:
          "Studio Mac is asleep, or Opensteer isn’t open on it. Wake it up and open Opensteer, then check again.",
        status: "offline",
      });
      expect(sleeping?.availableActions).toEqual([]);
      service.dispose();
    });

    it("leaves out a place only the computer running it can open, unless it is the one open", async () => {
      // A record from before an account had one Opensteer: no remote-access route, known only at
      // the loopback address of another computer.
      const record = () =>
        deployment({
          attachmentKey: null,
          name: "Opensteer",
          routes: [{ kind: "canonical", origin: "http://localhost:43127" }],
          source: "account",
        });
      const listed = record();
      const fixture = fakePorts({ deployments: [otherMac({ livenessExpiresAt: null }), listed] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      // An asleep computer stays: it opens again once it wakes.
      expect(service.snapshot().deployments.map(({ name }) => name)).toEqual(["Studio Mac"]);
      await expect(service.select(listed.id)).rejects.toThrow();
      service.dispose();

      const opened = record();
      const selected = fakePorts({ deployments: [opened], selectedDeploymentId: opened.id });
      selected.currentState.mockResolvedValueOnce(signedInAccount());
      const reopened = new DeploymentAccessService(selected.ports, selected.options);
      await reopened.initialize();
      // The place a person is in never vanishes under them; it says why it can't open.
      expect(reopened.snapshot().deployments[0]?.statusInfo).toEqual({
        label: "Can’t be opened from here",
        reason:
          "Opensteer can only be used on that computer right now. Open Opensteer there and sign in.",
        status: "offline",
      });
      reopened.dispose();
    });

    it("judges an Account place reached at its own address (a Cloud Computer) by reaching it", async () => {
      // A Cloud Computer is listed by the Account but reached natively at its
      // canonical origin: no Connect route and no Account lease, ever.
      const reached = deployment({
        name: "Cloud Computer",
        routes: [{ kind: "canonical", origin: "https://host.example.test" }],
        source: "account",
      });
      const silent = deployment({
        name: "Linux Home",
        routes: [{ kind: "canonical", origin: "https://host.example.test" }],
        source: "account",
      });
      const fixture = fakePorts({ deployments: [reached, silent] });
      fixture.probe.mockImplementation(async (id) =>
        id === reached.id ? "reachable" : "unreachable",
      );
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      // Not checked yet: nothing is claimed, and nothing says Remote access or asleep.
      expect(service.snapshot().deployments.map(({ statusInfo }) => statusInfo)).toEqual([
        { reason: null, status: "checking" },
        { reason: null, status: "checking" },
      ]);
      await service.checkDeployments();
      expect(fixture.probe).toHaveBeenCalledTimes(2);
      const [ready, notResponding] = service.snapshot().deployments;
      expect(ready?.statusInfo).toEqual({ reason: null, status: "ready" });
      expect(ready?.availableActions).toEqual(["select"]);
      expect(notResponding?.statusInfo).toEqual({
        label: "Not responding",
        reason:
          "Linux Home didn’t answer just now. Make sure it’s on and reachable, then try again.",
        status: "attention",
      });
      // Long after any lease could have lapsed, a reached place is still ready.
      fixture.clock.now += 60 * 60_000;
      await service.checkDeployments();
      expect(service.snapshot().deployments[0]?.statusInfo).toEqual({
        reason: null,
        status: "ready",
      });
      service.dispose();
    });

    it("reads a place the Account listed but could not reach as unreachable, not ready", async () => {
      const server = deployment({ name: "Studio server", source: "account" });
      const unreachable = [
        {
          deploymentId: server.id,
          name: "Studio server",
          reason: "host-unavailable" as const,
        },
      ];
      const fixture = fakePorts({ deployments: [server], directoryUnavailable: unreachable });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      expect(service.snapshot().deployments[0]?.statusInfo).toEqual({
        reason: "Studio server can’t be reached right now.",
        status: "offline",
      });
      service.dispose();
    });

    it("proves a place added by hand is there, and the same place, before calling it ready", async () => {
      const lab = deployment({ name: "Lab server" });
      const legacy = deployment({ name: "Old server" });
      const elsewhere = deployment({ name: "Moved server" });
      const gone = deployment({ name: "Gone server" });
      const fixture = fakePorts({ deployments: [lab, legacy, elsewhere, gone] });
      const outcomes = new Map<string, DeploymentProbeOutcome>([
        [lab.id, "reachable"],
        [legacy.id, "host-too-old"],
        [elsewhere.id, "identity-mismatch"],
        [gone.id, "unreachable"],
      ]);
      fixture.probe.mockImplementation(async (id) => outcomes.get(id) ?? "unreachable");
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();

      // Nothing has been checked yet, so nothing is claimed.
      expect(service.snapshot().deployments.map(({ statusInfo }) => statusInfo.status)).toEqual([
        "checking",
        "checking",
        "checking",
        "checking",
      ]);
      await service.checkDeployments();
      expect(service.snapshot().deployments.map(({ statusInfo }) => statusInfo)).toEqual([
        { reason: null, status: "ready" },
        {
          label: "Needs update",
          reason: "Old server needs an Opensteer update to work with this app.",
          status: "attention",
        },
        {
          label: "Can’t verify",
          reason: "Moved server didn’t answer at its address. Something else did.",
          status: "attention",
        },
        {
          label: "Not responding",
          reason:
            "Gone server didn’t answer just now. Make sure it’s on and reachable, then try again.",
          status: "attention",
        },
      ]);
      service.dispose();
    });

    it.each(["unreachable", "rejected"])(
      "keeps a manual place openable after an %s probe",
      async (outcome) => {
        const lab = deployment({ name: "Lab server" });
        const fixture = fakePorts({ deployments: [lab] });
        if (outcome === "unreachable") fixture.probe.mockResolvedValueOnce("unreachable");
        else fixture.probe.mockRejectedValueOnce(new HostTransportError("unreachable"));
        const service = new DeploymentAccessService(fixture.ports, fixture.options);
        await service.initialize();

        await service.checkDeployments();
        expect(service.snapshot().deployments[0]?.availableActions).toEqual(["select"]);
        await service.select(lab.id);
        expect(fixture.select).toHaveBeenCalledWith(lab.id);
        expect(fixture.establish).toHaveBeenCalledWith(lab.id, true);
        service.dispose();
      },
    );

    it("checks each place at most once while a check is still fresh", async () => {
      const lab = deployment({ name: "Lab server" });
      const fixture = fakePorts({ deployments: [lab] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      vi.mocked(fixture.ports.directory.syncAccountDeployments).mockClear();

      await Promise.all([service.checkDeployments(), service.checkDeployments()]);
      await service.checkDeployments();
      expect(fixture.probe).toHaveBeenCalledTimes(1);
      expect(fixture.ports.directory.syncAccountDeployments).toHaveBeenCalledTimes(0);

      fixture.clock.now += 6_000;
      await service.checkDeployments();
      expect(fixture.probe).toHaveBeenCalledTimes(2);
      expect(fixture.ports.directory.syncAccountDeployments).toHaveBeenCalledTimes(1);
      service.dispose();
    });

    it("says this computer is offline instead of blaming every other place", async () => {
      const lab = deployment({ name: "Lab server" });
      const fixture = fakePorts({ deployments: [lab, otherMac({ livenessExpiresAt: liveLease })] });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      fixture.network.online = false;

      await service.checkDeployments();
      expect(fixture.probe).not.toHaveBeenCalled();
      expect(service.snapshot().deployments.map(({ statusInfo }) => statusInfo)).toEqual(
        Array(2).fill({
          label: "You’re offline",
          reason: "This computer isn’t connected to the internet.",
          status: "attention",
        }),
      );
      service.dispose();
    });

    it("calls the place a person is connected to ready, whatever an old list says", async () => {
      const mac = otherMac({ livenessExpiresAt: "2026-10-20T19:00:00.000Z" });
      const fixture = fakePorts({
        deployments: [{ ...mac, lastUsedAt: "2026-10-19T10:00:00.000Z" }],
        selectedDeploymentId: mac.id,
      });
      fixture.currentState.mockResolvedValueOnce(signedInAccount());
      const service = new DeploymentAccessService(fixture.ports, fixture.options);
      await service.initialize();
      await settle();

      expect(service.snapshot().deployments[0]?.status).toBe("connected");
      expect(service.snapshot().deployments[0]?.statusInfo).toEqual({
        reason: null,
        status: "ready",
      });
      service.dispose();
    });
  });
});

describe("Sign out on a computer the agents don't run on", () => {
  const signedOut = (): DesktopAccountAuthState => ({
    account: { available: true, detail: null, identity: null, status: "signed-out" },
    schemaVersion: 2,
  });
  /** The intent file, shared across launches as the disk is. */
  function intentOnDisk() {
    let saved: PendingSignOut | null = null;
    let refusing = false;
    return {
      read: vi.fn(async () => saved),
      /** The file is there, but can't be read. */
      garble: () => {
        saved = "unreadable";
      },
      /** The disk refuses every write from now on. */
      refuse: () => {
        refusing = true;
      },
      saved: () => saved,
      write: vi.fn(async (who: { readonly issuer: string; readonly subject: string } | null) => {
        if (refusing) throw new Error("The disk is full.");
        saved = who ? { issuer: who.issuer, subject: who.subject } : null;
      }),
    };
  }
  async function launch(
    intent: ReturnType<typeof intentOnDisk>,
    account: DesktopAccountAuthState,
    prepare: (fixture: ReturnType<typeof fakePorts>) => void = () => undefined,
  ) {
    const fixture = fakePorts();
    fixture.currentState.mockResolvedValue(account);
    prepare(fixture);
    const ports = { ...fixture.ports, signOutIntent: intent };
    const service = new DeploymentAccessService(ports, fixture.options);
    await service.initialize();
    await settle();
    return { fixture, service };
  }

  it("stays signed out after a relaunch when leaving its Opensteers failed, and finishes leaving then", async () => {
    const intent = intentOnDisk();
    const ada = signedInAccount(testAccount);
    const first = await launch(intent, ada);
    // The live account is dropped, then leaving this computer's Opensteers fails.
    first.fixture.signOut.mockImplementationOnce(async () => {
      first.fixture.emitAccount(signedOut());
      throw new Error("This computer couldn’t leave its Opensteers.");
    });
    await expect(first.service.signOut()).rejects.toThrow("couldn’t leave");
    expect(first.service.snapshot().signOutState).toBe("incomplete");
    expect(intent.saved()).toEqual(testAccount);
    first.service.dispose();

    // Relaunched with the saved sign-in withheld: signed out, and the sign-out finishes first.
    const second = await launch(intent, signedOut());
    expect(second.fixture.signOut).toHaveBeenCalledOnce();
    expect(second.service.snapshot().account.status).toBe("signed-out");
    expect(second.service.snapshot().signOutState).toBeUndefined();
    expect(intent.saved()).toBeNull();
    second.service.dispose();
  });

  it("signs out again an account a relaunch restored before its sign-out finished", async () => {
    const intent = intentOnDisk();
    await intent.write(testAccount);
    const relaunch = await launch(intent, signedInAccount(testAccount));
    expect(relaunch.fixture.signOut).toHaveBeenCalledOnce();
    expect(intent.saved()).toBeNull();
    relaunch.service.dispose();

    // A different account signed in meanwhile is theirs to keep.
    await intent.write(testAccount);
    const other = await launch(intent, signedInAccount());
    expect(other.fixture.signOut).not.toHaveBeenCalled();
    expect(intent.saved()).toBeNull();
    other.service.dispose();
  });

  it("stops before changing anything when it can't save that a sign-out began", async () => {
    const intent = intentOnDisk();
    const { fixture, service } = await launch(intent, signedInAccount(testAccount));
    intent.refuse();
    await expect(service.signOut()).rejects.toThrow(signOutUnsavedSentence);
    expect(fixture.signOut).not.toHaveBeenCalled();
    expect(service.snapshot().account.status).toBe("signed-in");
    expect(service.snapshot().signOutState).toBeUndefined();
    expect(intent.saved()).toBeNull();
    service.dispose();
  });

  it("stays signed out when the intent can't be read, and a sign-in here clears it", async () => {
    const intent = intentOnDisk();
    intent.garble();
    // Unreadable is a sign-out still pending: it is finished for whoever is saved.
    const finished = await launch(intent, signedOut());
    expect(finished.fixture.signOut).toHaveBeenCalledOnce();
    expect(finished.service.snapshot().account.status).toBe("signed-out");
    expect(intent.saved()).toBeNull();
    finished.service.dispose();

    // Finishing it failed too: still signed out, until the person signs in here again.
    intent.garble();
    const stuck = await launch(intent, signedOut(), (fixture) =>
      fixture.signOut.mockRejectedValueOnce(new Error("This computer couldn’t leave.")),
    );
    expect(stuck.fixture.signOut).toHaveBeenCalledOnce();
    expect(stuck.service.snapshot().account.status).toBe("signed-out");
    expect(intent.saved()).toBe("unreadable");
    await stuck.service.signIn();
    stuck.fixture.emitAccount(signedInAccount(testAccount));
    await settle();
    expect(stuck.service.snapshot().account.status).toBe("signed-in");
    expect(stuck.fixture.signOut).toHaveBeenCalledOnce();
    expect(intent.saved()).toBeNull();
    stuck.service.dispose();
  });

  it("drops the intent when the sign-out finishes, or when the account never left", async () => {
    const intent = intentOnDisk();
    const finished = await launch(intent, signedInAccount(testAccount));
    await finished.service.signOut();
    expect(intent.write).toHaveBeenCalledWith(expect.objectContaining(testAccount));
    expect(intent.saved()).toBeNull();
    finished.service.dispose();

    const refused = await launch(intent, signedInAccount(testAccount));
    refused.fixture.signOut.mockRejectedValueOnce(new Error("The keychain refused."));
    await expect(refused.service.signOut()).rejects.toThrow("The keychain refused.");
    expect(refused.service.snapshot().account.status).toBe("signed-in");
    expect(intent.saved()).toBeNull();
    refused.service.dispose();
  });
});

function expiredAccount(): DesktopAccountAuthState {
  return {
    account: {
      available: true,
      detail: "Your Opensteer account authorization expired. Sign in again.",
      identity: null,
      status: "error",
    },
    schemaVersion: 2,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

/** The account `signedInAccount()` signs in by default, and the one Account rows belong to. */
const testAccount = {
  issuer: "https://accounts.opensteer.test",
  subject: "acct_0192f4a1-1111-4000-8000-000000000001",
};

function signedInAccount(
  identity: { readonly issuer: string; readonly subject: string } = {
    issuer: testAccount.issuer,
    subject: `acct_${crypto.randomUUID()}`,
  },
): DesktopAccountAuthState {
  return {
    account: {
      available: true,
      detail: null,
      identity,
      status: "signed-in",
    },
    schemaVersion: 2,
  };
}

function fakePorts(
  options: {
    readonly deployments?: CatalogProjection["deployments"];
    /** What the Account lists as the signed-in account's own, this Mac's Opensteer included. */
    readonly directoryOwned?: readonly string[];
    readonly directoryUnavailable?: readonly DeploymentAccessUnavailable[];
    readonly personal?: DeploymentAccessPorts["personal"]["status"];
    readonly joined?: readonly string[];
    readonly selectedDeploymentId?: string;
    /** A development build with no account service: setting up needs no sign-in. */
    readonly accountFree?: boolean;
  } = {},
) {
  let joined: ReadonlySet<string> = new Set(options.joined ?? []);
  const devicesListeners = new Set<() => void>();
  const clock = { now: Date.parse("2026-10-20T20:00:00.000Z") };
  const network = { online: true };
  const probe = vi.fn(
    async (_deploymentId: string, _signal: AbortSignal): Promise<DeploymentProbeOutcome> =>
      "reachable",
  );
  const signedOut: DesktopAccountAuthState = {
    account: { available: true, detail: null, identity: null, status: "signed-out" },
    schemaVersion: 2,
  };
  const authorizing: DesktopAccountAuthState = {
    account: {
      available: true,
      detail: "Finish in your browser.",
      identity: null,
      status: "authorizing",
    },
    schemaVersion: 2,
  };
  const catalog: CatalogProjection = {
    deployments: options.deployments ?? [],
    revision: 1,
    selectedDeploymentId: options.selectedDeploymentId ?? null,
  };
  const beginSignIn = vi.fn(async () => authorizing);
  const select = vi.fn(async (deploymentId: string) => {
    projection = {
      deployments: projection.deployments,
      revision: projection.revision + 1,
      selectedDeploymentId: deploymentId,
    };
    return projection;
  });
  const establish = vi.fn(async (deploymentId: string): Promise<HostSessionObservation> => ({
    attachmentKey:
      projection.deployments.find(({ id }) => id === deploymentId)?.key ??
      `attachment:${deploymentId}`,
    deploymentId,
    outcome: "ready",
  }));
  const abandonAuthorization = vi.fn((_deploymentId: string) => undefined);
  const readCatalog = vi.fn(async () => projection);
  const currentState = vi.fn(async () => signedOut);
  const signOut = vi.fn(async () => signedOut);
  const accountListeners = new Set<(state: DesktopAccountAuthState) => void>();
  const catalogListeners = new Set<() => void>();
  const hostSessionListeners = new Set<(observation: HostSessionObservation) => void>();
  let projection: CatalogProjection = catalog;
  const personalListeners = new Set<
    (status: DeploymentAccessPorts["personal"]["status"]) => void
  >();
  const personalAccountStatus = vi.fn(
    async (): Promise<DesktopPersonalAccountLinkStatus> => personalLinkStatus,
  );
  const ports: DeploymentAccessPorts = {
    account: {
      available: !options.accountFree,
      beginReauthorization: vi.fn(async () => authorizing),
      beginSignIn,
      currentState,
      signOut,
      subscribe: (listener) => {
        accountListeners.add(listener);
        return () => accountListeners.delete(listener);
      },
    },
    catalog: {
      read: readCatalog,
      select,
      subscribe: (listener) => {
        catalogListeners.add(listener);
        return () => catalogListeners.delete(listener);
      },
    },
    devices: {
      joinedDeploymentIds: async () => joined,
      subscribe: (listener) => {
        devicesListeners.add(listener);
        return () => devicesListeners.delete(listener);
      },
    },
    direct: {
      addRoute: vi.fn(async () => catalog),
      connect: vi.fn(async () => catalog),
    },
    directory: {
      syncAccountDeployments: vi.fn(async () => ({
        changed: true,
        destination: listedDestination(
          projection.deployments,
          options.directoryUnavailable ?? [],
          clock.now,
        ),
        owned: options.directoryOwned ?? [],
        unavailable: options.directoryUnavailable ?? [],
      })),
    },
    hostSession: {
      abandonAuthorization,
      closeCurrent: vi.fn(async () => undefined),
      establish,
      subscribe: (listener: (observation: HostSessionObservation) => void) => {
        hostSessionListeners.add(listener);
        return () => hostSessionListeners.delete(listener);
      },
    },
    personal: {
      start: vi.fn(async () => personalStatus),
      status: options.personal ?? personalStatus,
      subscribe: (listener) => {
        personalListeners.add(listener);
        return () => personalListeners.delete(listener);
      },
    },
    personalAccount: {
      link: vi.fn(async () => personalLinkStatus),
      resetJournal: vi.fn(async () => personalLinkStatus),
      status: personalAccountStatus,
      subscribe: () => () => undefined,
      unlink: vi.fn(async () => personalLinkStatus),
    },
    places: {
      online: () => network.online,
      probe,
    },
    askKeychainAgain: null,
  };
  return {
    abandonAuthorization,
    beginSignIn,
    clock,
    network,
    options: { now: () => clock.now },
    probe,
    currentState,
    emitAccount(state: DesktopAccountAuthState) {
      for (const listener of accountListeners) listener(state);
    },
    emitCatalog(next: Omit<CatalogProjection, "revision">) {
      projection = { ...next, revision: projection.revision + 1 };
      for (const listener of catalogListeners) listener();
    },
    /** What the next projection read returns, as a supervisor status change re-reads it. */
    replaceCatalog(next: Omit<CatalogProjection, "revision">) {
      projection = { ...next, revision: projection.revision + 1 };
    },
    emitJoined(ids: readonly string[]) {
      joined = new Set(ids);
      for (const listener of devicesListeners) listener();
    },
    emitHostSession(observation: HostSessionObservation) {
      for (const listener of hostSessionListeners) listener(observation);
    },
    establish,
    emitPersonal(status: DeploymentAccessPorts["personal"]["status"]) {
      for (const listener of personalListeners) listener(status);
    },
    personalAccountStatus,
    ports,
    readCatalog,
    select,
    signOut,
  };
}

const personalStatus = {
  canStart: true,
  components: {
    browser: { state: "stopped" as const, version: null },
    host: { state: "stopped" as const, version: null },
    messaging: { state: "stopped" as const, version: null },
    postgresql: { state: "stopped" as const, version: null },
    runner: { state: "stopped" as const, version: null },
  },
  deploymentId: null,
  environmentId: null,
  issue: null,
  schemaVersion: 1 as const,
  state: "stopped" as const,
  step: null,
};

const readyPersonalStatus = {
  ...personalStatus,
  canStart: false,
  deploymentId: createId("deployment"),
  environmentId: createId("environment"),
  state: "ready" as const,
  step: "ready" as const,
};

const personalLinkStatus = {
  account: null,
  deploymentId: null,
  displayName: null,
  status: "unavailable" as const,
  unlinkStep: null,
};

function deployment(
  overrides: {
    readonly attachmentKey?: string | null;
    readonly id?: string;
    readonly kind?: "personal";
    readonly lastUsedAt?: string | null;
    readonly name?: string;
    readonly onThisComputer?: boolean;
    readonly routes?: readonly { readonly kind: "canonical" | "direct"; readonly origin: string }[];
    readonly source?: "account" | "manual" | "this-device";
    /** Which account listed an Account row; by default the one `signedInAccount()` signs in. */
    readonly accountOwner?: { readonly issuer: string; readonly subject: string } | null;
    /** An Account Personal row's signed Connect route and its liveness lease. */
    readonly connect?: { readonly livenessExpiresAt: string | null } | null;
  } = {},
): CatalogProjection["deployments"][number] {
  const origin = "https://host.example.test";
  const summary = DesktopDeploymentSummarySchema.parse({
    // This computer's own Host is reached as its owner while it is serving; an
    // Account row with a Connect route through that route; any other natively.
    access:
      overrides.attachmentKey === null
        ? null
        : overrides.onThisComputer
          ? "owner"
          : overrides.connect != null
            ? "connect"
            : "native",
    activeOrigin: origin,
    canonicalOrigin: origin,
    id: overrides.id ?? createId("deployment"),
    kind: overrides.kind ?? "personal",
    lastUsedAt: overrides.lastUsedAt ?? null,
    name: overrides.name ?? "Host",
    onThisComputer: overrides.onThisComputer ?? false,
    routes: (overrides.routes ?? [{ kind: "canonical", origin }]).map((route) => ({
      ...route,
      selected: route.origin === origin,
    })),
  });
  return {
    ...summary,
    accountOwner:
      overrides.accountOwner !== undefined
        ? overrides.accountOwner
        : overrides.source === "account"
          ? testAccount
          : null,
    accountLivenessExpiresAt: overrides.connect?.livenessExpiresAt ?? null,
    hasAccountConnectRoute: overrides.connect != null,
    hasVerifiedAccountRoute: overrides.connect != null,
    key:
      overrides.attachmentKey === undefined ? `attachment:${summary.id}` : overrides.attachmentKey,
    source: overrides.source ?? "manual",
  };
}

/**
 * Where the account's list sends this Mac, as the directory's shared rule would from what the
 * fake lists: the account's rows on other computers and the ones it couldn't reach. A row only
 * its own computer can open is left out while anything else is listed.
 */
function listedDestination(
  rows: CatalogProjection["deployments"],
  unavailable: readonly DeploymentAccessUnavailable[],
  now: number,
): AccountDestination {
  const listed: AccountOpensteer[] = [
    ...rows
      .filter(({ onThisComputer, source }) => source === "account" && !onThisComputer)
      .map((row) => ({
        cantOpen:
          !row.hasAccountConnectRoute && row.key === null
            ? ("unreachable" as const)
            : row.hasAccountConnectRoute &&
                (row.accountLivenessExpiresAt === null ||
                  Date.parse(row.accountLivenessExpiresAt) <= now)
              ? ("asleep" as const)
              : null,
        computer: row.name,
        deploymentId: DeploymentIdSchema.parse(row.id),
        kind: "computer" as const,
        name: "Its first computer",
      })),
    ...unavailable
      .filter(({ deploymentId }) => !rows.some(({ id }) => id === deploymentId))
      .map(({ deploymentId, kind, name }) => ({
        cantOpen: kind === "cloud" ? ("not-responding" as const) : ("asleep" as const),
        computer: name,
        deploymentId,
        kind: kind ?? ("computer" as const),
        name: "Its first computer",
      })),
  ];
  const reachable = listed.filter(({ cantOpen }) => cantOpen !== "unreachable");
  const opensteers = reachable.length > 0 ? reachable : listed.slice(0, 1);
  const [only] = opensteers;
  if (opensteers.length > 1) return { kind: "choose", opensteers };
  if (!only) return { kind: "where" };
  return { kind: only.cantOpen ? "cant-open" : "open", opensteer: only };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("the main computer", () => {
  const ada = { issuer: testAccount.issuer, subject: testAccount.subject };
  const bea = { issuer: testAccount.issuer, subject: "acct_0192f4a1-2222-4000-8000-000000000002" };
  const refusal = () =>
    Object.assign(new Error("This account already has its Opensteer."), {
      code: "conflict",
      reason: "account-deployment-quota-exceeded",
    });

  /** A Mac whose own Opensteer is running, with the given account link and marks. */
  function mainComputer(
    input: {
      readonly link?: "unlinked" | "linked";
      readonly marks?: StoredMainComputerMarks;
      readonly reach?: "off" | "connect" | "private";
      readonly deployments?: CatalogProjection["deployments"];
      /** What the Account lists as the signed-in account's own. */
      readonly owned?: readonly string[];
      readonly signedIn?: { readonly issuer: string; readonly subject: string } | null;
      /** This Mac's Opensteer's supervisor status; running and ready by default. */
      readonly personal?: DeploymentAccessPorts["personal"]["status"];
      /** Opensteer moving onto this Mac. */
      readonly moves?: DeploymentAccessPorts["moves"];
      /** Which Opensteers IT lets this Mac join. */
      readonly company?: DeploymentAccessPorts["company"];
    } = {},
  ) {
    const fixture = fakePorts({
      deployments: input.deployments ?? [],
      directoryOwned: input.owned ?? [],
      personal: input.personal ?? readyPersonalStatus,
    });
    const here = readyPersonalStatus.deploymentId;
    const linkOf = (
      status: "unlinked" | "linked",
      account: { readonly issuer: string; readonly subject: string } | null,
    ): DesktopPersonalAccountLinkStatus =>
      ({
        account: status === "linked" ? account : null,
        deploymentId: here,
        displayName: null,
        status,
        unlinkStep: null,
      }) as DesktopPersonalAccountLinkStatus;
    let link = linkOf(input.link ?? "unlinked", input.signedIn ?? ada);
    fixture.personalAccountStatus.mockImplementation(async () => link);
    const linkCall = fixture.ports.personalAccount.link as ReturnType<
      typeof vi.fn<() => Promise<DesktopPersonalAccountLinkStatus>>
    >;
    // A link makes this Mac's Opensteer the account's that is signed in when it is sent.
    linkCall.mockImplementation(async () => {
      const now = service.snapshot().account;
      link = linkOf(
        "linked",
        now.issuer && now.subject
          ? { issuer: now.issuer, subject: now.subject }
          : (input.signedIn ?? ada),
      );
      return link;
    });
    let stored: StoredMainComputerMarks = input.marks ?? null;
    let reach = input.reach ?? "off";
    const port = {
      localHome: vi.fn(async () => ({ deploymentId: here, name: "Studio Mac" })),
      marks: {
        read: vi.fn(async () => stored),
        write: vi.fn(async (next: MainComputerMarks) => {
          stored = next;
        }),
      },
      // Stopping it leaves its supervisor saying so, as the real one does before park returns.
      park: vi.fn(async () => {
        const status = fixture.ports.personal.status;
        if (status.deploymentId === here && status.state !== "stopped")
          fixture.emitPersonal({ ...status, canStart: true, state: "stopped", step: null });
      }),
      reach: vi.fn(async () => reach),
      releaseLease: vi.fn(async () => undefined),
      turnOnReach: vi.fn(async () => {
        reach = "connect";
      }),
    };
    const timers: { run: () => void; ms: number }[] = [];
    const ports: DeploymentAccessPorts = {
      ...fixture.ports,
      mainComputer: port,
      ...(input.moves ? { moves: input.moves } : {}),
      ...(input.company ? { company: input.company } : {}),
    };
    if (input.signedIn !== null)
      fixture.currentState.mockResolvedValue(signedInAccount(input.signedIn ?? ada));
    const service = new DeploymentAccessService(ports, {
      ...fixture.options,
      setTimer: (run, ms) => {
        timers.push({ ms, run });
        return () => undefined;
      },
    });
    return {
      fixture,
      here,
      link: linkCall,
      marks: () => (stored === "unreadable" ? null : stored),
      storedMarks: () => stored,
      port,
      service,
      setLink: (status: "unlinked" | "linked") => {
        link = linkOf(status, input.signedIn ?? ada);
      },
      timers,
      async start() {
        await service.initialize();
        await settle();
        await service.mainComputerSettled();
      },
    };
  }

  function marksFor(
    deploymentId: string,
    overrides: Partial<MainComputerMarks> = {},
  ): MainComputerMarks {
    return {
      deploymentId,
      owner: null,
      parked: null,
      retired: false,
      schemaVersion: 1,
      ...overrides,
    };
  }

  describe("whose saved copy a window may show before this Mac's Host answers", () => {
    const here = readyPersonalStatus.deploymentId;
    const row = deployment({
      id: here,
      lastUsedAt: "2026-08-20T10:00:00.000Z",
      onThisComputer: true,
      source: "this-device",
    });
    /** A launch of a set-up main computer whose Host isn't up: only its marks say whose it is. */
    const launch = (input: Parameters<typeof mainComputer>[0] = {}) => {
      const mac = mainComputer({
        marks: marksFor(here, { owner: { email: null, ...ada } }),
        personal: { ...readyPersonalStatus, state: "starting", step: "starting-host" },
        ...input,
      });
      mac.fixture.personalAccountStatus.mockResolvedValue(personalLinkStatus);
      mac.fixture.replaceCatalog({ deployments: [row], selectedDeploymentId: here });
      return mac;
    };
    const copyOf = (who: typeof ada) => JSON.stringify([new URL(who.issuer).origin, who.subject]);
    /** Everything main names from here on, a row it keeps out of sight counting as nobody's. */
    const named = (service: DeploymentAccessService, id: string = here) => {
      const seen = new Set<string | null | undefined>();
      const read = () => {
        const shown = service.snapshot().deployments.find((each) => each.id === id);
        return shown ? shown.heldAccount : null;
      };
      service.subscribe(() => seen.add(read()));
      return { read, seen };
    };

    it("is the account's signed in here from the first snapshot, with no network", async () => {
      const mac = launch();
      mac.fixture.network.online = false;
      const { seen } = named(mac.service);
      await mac.start();
      expect(seen).toEqual(new Set([copyOf(ada)]));
      mac.service.dispose();
    });

    it("is nobody's from the first word of a Sign out, and theirs again when they are back", async () => {
      const mac = launch();
      await mac.start();
      const { read, seen } = named(mac.service);
      await mac.service.signOut();
      expect(seen).toEqual(new Set([null]));
      mac.fixture.emitAccount(signedInAccount(ada));
      await settle();
      expect(read()).toBe(copyOf(ada));
      mac.service.dispose();
    });

    it("is nobody's once a new sign-in is cancelled, which signs out", async () => {
      const mac = launch();
      await mac.start();
      const { read } = named(mac.service);
      const { account, schemaVersion } = signedInAccount(ada);
      mac.fixture.emitAccount({ account: { ...account, status: "authorizing" }, schemaVersion });
      await mac.service.cancel();
      expect(mac.fixture.signOut).toHaveBeenCalledTimes(1);
      mac.fixture.emitAccount(await mac.fixture.signOut());
      await settle();
      expect(read()).toBeNull();
      mac.service.dispose();
    });

    it("is whoever's is signed in for an Opensteer unlinked from the account before", async () => {
      const mac = mainComputer({ deployments: [row], signedIn: bea });
      mac.fixture.replaceCatalog({ deployments: [row], selectedDeploymentId: here });
      const { seen } = named(mac.service);
      await mac.start();
      await mac.service.mainComputerSettled();
      expect(seen).toEqual(new Set([copyOf(bea)]));
      mac.service.dispose();
    });

    it.each([
      ["nobody is signed in", { signedIn: null }],
      ["another account is", { signedIn: bea }],
      ["nothing here says whose it is", { marks: null }],
      ["what this Mac keeps about it can't be read", { marks: "unreadable" as const }],
      [
        "a Sign out here was cut short",
        {
          marks: marksFor(here, {
            owner: { email: null, ...ada },
            parked: { ...ada, signingOut: true as const },
          }),
        },
      ],
      [
        "the account's Opensteer replaced it on another computer",
        { marks: marksFor(here, { owner: { email: null, ...ada }, retired: true }) },
      ],
      [
        "Opensteer is moving onto this Mac",
        {
          moves: {
            startNewOffer: () => null,
            move: () => ({
              kind: "change" as const,
              step: "fetching" as const,
              until: null,
              problem: null,
              neededBytes: null,
            }),
            notice: () => null,
            subscribe: () => () => undefined,
          },
        },
      ],
    ])("is nobody's while %s", async (_, input) => {
      const mac = launch(input as Parameters<typeof mainComputer>[0]);
      const { read, seen } = named(mac.service);
      await mac.service.initialize();
      expect(read()).toBeNull();
      expect(seen).toEqual(new Set([null]));
      mac.service.dispose();
    });

    it("isn't said of an Opensteer on another computer, nor in a build without accounts", async () => {
      const other = deployment({ accountOwner: ada, source: "account" });
      for (const [id, options] of [
        [other.id, { deployments: [other], joined: [other.id], selectedDeploymentId: other.id }],
        [here, { accountFree: true, deployments: [row], selectedDeploymentId: here }],
      ] as const) {
        const fixture = fakePorts(options);
        fixture.currentState.mockResolvedValue(signedInAccount(ada));
        const service = new DeploymentAccessService(fixture.ports, fixture.options);
        const { read } = named(service, id);
        await service.initialize();
        await settle();
        expect(read()).toBeUndefined();
        service.dispose();
      }
    });
  });

  it("makes a signed-in Mac's own Opensteer the account's and reachable, once, whatever triggers it again", async () => {
    const mac = mainComputer();
    await mac.start();
    expect(mac.link).toHaveBeenCalledTimes(1);
    expect(mac.port.turnOnReach).toHaveBeenCalledTimes(1);
    expect(mac.marks()?.owner).toMatchObject(ada);
    expect(mac.service.snapshot().mainComputer).toMatchObject({ here: "main", elsewhere: null });
    // Back online, awake again, a new snapshot: converged, so nothing happens.
    mac.service.networkChanged();
    mac.service.wake();
    await settle();
    await mac.service.mainComputerSettled();
    expect(mac.link).toHaveBeenCalledTimes(1);
    expect(mac.port.turnOnReach).toHaveBeenCalledTimes(1);
    expect(mac.port.park).not.toHaveBeenCalled();
    mac.service.dispose();
  });

  it("turns reaching on for a Mac whose Remote access was left off, with no switch to set", async () => {
    const mac = mainComputer({
      link: "linked",
      marks: null,
      reach: "off",
    });
    mac.port.marks.read.mockResolvedValue(marksFor(readyPersonalStatus.deploymentId));
    await mac.start();
    expect(mac.link).not.toHaveBeenCalled();
    expect(mac.port.turnOnReach).toHaveBeenCalledTimes(1);
    mac.service.dispose();
  });

  it("moves a Mac an earlier app left on a private network to the account, so new devices can sign in", async () => {
    const mac = mainComputer({ link: "linked", marks: null, reach: "private" });
    mac.port.marks.read.mockResolvedValue(marksFor(readyPersonalStatus.deploymentId));
    await mac.start();
    expect(mac.port.turnOnReach).toHaveBeenCalledTimes(1);
    mac.service.dispose();
  });

  it("never links when the account's Opensteer runs on another computer, and offers adding this Mac", async () => {
    const cloud = deployment({
      lastUsedAt: "2026-10-01T00:00:00.000Z",
      name: "Cloud Computer",
      source: "account",
    });
    const mac = mainComputer({ deployments: [cloud] });
    await mac.start();
    expect(mac.link).not.toHaveBeenCalled();
    expect(mac.port.turnOnReach).not.toHaveBeenCalled();
    expect(mac.service.snapshot().mainComputer).toMatchObject({
      elsewhere: { deploymentId: cloud.id, name: "Cloud Computer" },
      here: "unlinked",
      hereName: "Studio Mac",
    });
    mac.service.dispose();
  });

  it("tries again with backoff when a refusal was a reservation, not an Opensteer elsewhere", async () => {
    // An abandoned checkout or another Mac's expiring link held the slot; the list names none.
    const mac = mainComputer();
    mac.link.mockRejectedValueOnce(refusal());
    await mac.start();
    expect(mac.link).toHaveBeenCalledTimes(1);
    expect(mac.service.snapshot().mainComputer?.elsewhere).toBeNull();
    expect(mac.timers.map(({ ms }) => ms)).toEqual([5_000]);
    // Once the reservation expired, the retry links this Mac.
    mac.timers.at(-1)!.run();
    await settle();
    await mac.service.mainComputerSettled();
    expect(mac.link).toHaveBeenCalledTimes(2);
    expect(mac.service.snapshot().mainComputer?.here).toBe("main");
    mac.service.dispose();
  });

  it("takes the account refusing a second Opensteer as final: no retry and no loop", async () => {
    const mac = mainComputer();
    const elsewhere = createId("deployment");
    mac.link.mockRejectedValue(refusal());
    // The list read after the refusal names the account's Opensteer, on a computer it can't reach.
    vi.mocked(mac.fixture.ports.directory.syncAccountDeployments).mockImplementation(async () => {
      const unavailable =
        mac.link.mock.calls.length > 0
          ? [{ deploymentId: elsewhere, name: "Studio", reason: "host-unavailable" as const }]
          : [];
      return {
        changed: true,
        destination: listedDestination([], unavailable, 0),
        owned: [],
        unavailable,
      };
    });
    await mac.start();
    expect(mac.link).toHaveBeenCalledTimes(1);
    expect(mac.timers).toEqual([]);
    expect(mac.service.snapshot().mainComputer).toMatchObject({
      elsewhere: { deploymentId: elsewhere, name: "Studio" },
      here: "unlinked",
    });
    mac.service.networkChanged();
    mac.service.wake();
    await settle();
    await mac.service.mainComputerSettled();
    expect(mac.link).toHaveBeenCalledTimes(1);
    mac.service.dispose();
  });

  it("still completes Sign out when releasing the main computer's lease fails (Account unreachable)", async () => {
    const mac = mainComputer();
    await mac.start();
    mac.port.releaseLease.mockRejectedValue(new Error("Account unreachable"));
    await mac.service.signOut();
    expect(mac.port.releaseLease).toHaveBeenCalledTimes(1);
    expect(mac.port.park).toHaveBeenCalledTimes(1);
    expect(mac.fixture.signOut).toHaveBeenCalledTimes(1);
    expect(mac.marks()?.parked).toEqual(ada);
    mac.service.dispose();
  });

  it("starts a set-up Mac offline with nothing to do and no account call it can't make", async () => {
    const here = readyPersonalStatus.deploymentId;
    const mac = mainComputer({
      link: "linked",
      marks: marksFor(here, { owner: { email: null, ...ada } }),
      reach: "connect",
    });
    mac.fixture.network.online = false;
    (
      mac.fixture.ports.directory.syncAccountDeployments as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new Error("The account list could not be read offline."));
    await mac.start();
    expect(mac.link).not.toHaveBeenCalled();
    expect(mac.port.turnOnReach).not.toHaveBeenCalled();
    expect(mac.port.park).not.toHaveBeenCalled();
    expect(mac.timers).toEqual([]);
    expect(mac.service.snapshot().mainComputer).toMatchObject({ here: "main", online: false });
    mac.service.dispose();
  });

  it("keeps Opensteer running when a sign-in expires: that isn't signing out", async () => {
    const mac = mainComputer();
    await mac.start();
    mac.fixture.emitAccount(expiredAccount());
    await settle();
    await mac.service.mainComputerSettled();
    expect(mac.port.park).not.toHaveBeenCalled();
    expect(mac.marks()?.parked).toBeNull();
    expect(mac.service.snapshot().mainComputer?.here).toBe("main");
    mac.service.dispose();
  });

  it("holds a move onto this Mac for the whole of Sign out, as it holds the main computer", async () => {
    const order: string[] = [];
    const moves: NonNullable<DeploymentAccessPorts["moves"]> = {
      startNewOffer: () => null,
      move: () => null,
      notice: () => null,
      subscribe: () => () => undefined,
      suspend: async () => {
        order.push("moves suspended");
        return () => order.push("moves released");
      },
    };
    const mac = mainComputer({ moves });
    await mac.start();
    mac.port.park.mockImplementation(async () => {
      order.push("park");
    });
    mac.fixture.signOut.mockImplementation(async () => {
      order.push("account sign-out");
      return {
        account: { available: true, detail: null, identity: null, status: "signed-out" },
        schemaVersion: 2,
      };
    });
    await mac.service.signOut();
    expect(order).toEqual(["moves suspended", "park", "account sign-out", "moves released"]);
    mac.service.dispose();
  });

  it("stops Opensteer on Sign out, deleting nothing, and starts it again when the same account signs in", async () => {
    const mac = mainComputer();
    await mac.start();
    const order: string[] = [];
    mac.port.releaseLease.mockImplementation(async () => {
      order.push("release-lease");
    });
    mac.port.park.mockImplementation(async () => {
      order.push(`park (parked mark: ${mac.marks()?.parked ? "written" : "missing"})`);
    });
    mac.fixture.signOut.mockImplementation(async () => {
      order.push("account sign-out");
      return {
        account: { available: true, detail: null, identity: null, status: "signed-out" },
        schemaVersion: 2,
      };
    });
    await mac.service.signOut();
    expect(order).toEqual(["release-lease", "park (parked mark: written)", "account sign-out"]);
    expect(mac.marks()?.parked).toEqual(ada);
    mac.fixture.emitAccount({
      account: { available: true, detail: null, identity: null, status: "signed-out" },
      schemaVersion: 2,
    });
    await settle();
    expect(mac.service.snapshot().mainComputer?.here).toBe("parked");
    expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
    mac.fixture.emitAccount(signedInAccount(ada));
    await settle();
    await mac.service.mainComputerSettled();
    expect(mac.fixture.ports.personal.start).toHaveBeenCalledTimes(1);
    expect(mac.marks()?.parked).toBeNull();
    expect(mac.link).toHaveBeenCalledTimes(1);
    mac.service.dispose();
  });

  it("still completes Sign out when releasing the main computer's lease fails (Account unreachable)", async () => {
    const mac = mainComputer();
    await mac.start();
    mac.port.releaseLease.mockRejectedValue(new Error("Account unreachable"));
    await mac.service.signOut();
    expect(mac.port.releaseLease).toHaveBeenCalledTimes(1);
    expect(mac.port.park).toHaveBeenCalledTimes(1);
    expect(mac.fixture.signOut).toHaveBeenCalledTimes(1);
    expect(mac.marks()?.parked).toEqual(ada);
    mac.service.dispose();
  });

  it("stops another account's running Opensteer when someone else signs in, and hides it from them", async () => {
    const here = readyPersonalStatus.deploymentId;
    const local = deployment({
      id: here,
      kind: "personal",
      name: "Studio Mac",
      onThisComputer: true,
      source: "this-device",
    });
    // Ada's sign-in ended on its own (an expired session never stops anything), so her
    // Opensteer is still running when Bea signs in here.
    const mac = mainComputer({
      deployments: [local],
      link: "linked",
      marks: marksFor(here, { owner: { email: "ada@example.test", ...ada } }),
      reach: "connect",
      signedIn: null,
    });
    await mac.start();
    mac.fixture.emitAccount(signedInAccount(bea));
    await settle();
    await mac.service.mainComputerSettled();
    // Stopped once, kept for Ada, and her other devices told it is signed out.
    expect(mac.port.releaseLease).toHaveBeenCalledTimes(1);
    expect(mac.port.park).toHaveBeenCalledTimes(1);
    expect(mac.marks()?.parked).toEqual(ada);
    expect(mac.link).not.toHaveBeenCalled();
    // Nothing of Ada's reaches Bea: no row, no setup, no selection.
    const snapshot = mac.service.snapshot();
    expect(snapshot.mainComputer?.here).toBe("other-account");
    expect(snapshot.deployments.some(({ id }) => id === here)).toBe(false);
    expect(snapshot.personalSetup).toBeNull();
    expect(snapshot.selectedDeploymentId).not.toBe(here);
    await expect(mac.service.select(here)).rejects.toThrow();
    // Ada signing in again starts it as after any Sign out.
    mac.fixture.emitAccount(signedInAccount(ada));
    await settle();
    await mac.service.mainComputerSettled();
    expect(mac.fixture.ports.personal.start).toHaveBeenCalledTimes(1);
    expect(mac.marks()?.parked).toBeNull();
    mac.service.dispose();
  });

  it("starts nothing for a different account on a Mac with someone else's stopped Opensteer", async () => {
    const here = readyPersonalStatus.deploymentId;
    const mac = mainComputer({
      link: "linked",
      marks: marksFor(here, {
        owner: { email: "ada@example.test", ...ada },
        parked: ada,
      }),
      signedIn: null,
    });
    await mac.start();
    mac.fixture.emitAccount(signedInAccount(bea));
    await settle();
    await mac.service.mainComputerSettled();
    expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
    expect(mac.link).not.toHaveBeenCalled();
    expect(mac.service.snapshot().mainComputer).toMatchObject({
      here: "other-account",
      hereName: null,
    });
    // What Erase would remove, bound to both accounts; nothing once the owner is back.
    expect(mac.service.eraseTarget()).toEqual({ account: bea, deploymentId: here, owner: ada });
    mac.fixture.emitAccount(signedInAccount(ada));
    await settle();
    expect(mac.service.eraseTarget()).toBeNull();
    mac.service.dispose();
  });

  it("adds a Mac with someone else's stopped Opensteer to the account's, leaving that one as it is", async () => {
    const here = readyPersonalStatus.deploymentId;
    const cloud = deployment({ accountOwner: bea, name: "Cloud Computer", source: "account" });
    const mac = mainComputer({
      deployments: [cloud],
      link: "linked",
      marks: marksFor(here, {
        owner: { email: "ada@example.test", ...ada },
        parked: ada,
      }),
      signedIn: null,
    });
    await mac.start();
    mac.fixture.emitAccount(signedInAccount(bea));
    await settle();
    await mac.service.mainComputerSettled();
    expect(mac.service.snapshot().mainComputer?.here).toBe("other-account");
    const parks = mac.port.park.mock.calls.length;
    const result = await mac.service.addThisMac(cloud.id);
    expect(result).toEqual({ opened: true });
    expect(mac.fixture.select).toHaveBeenCalledWith(cloud.id);
    // Ada's Opensteer stays parked for Ada: never retired, started or linked to Bea.
    expect(mac.marks()?.parked).toEqual(ada);
    expect(mac.marks()?.retired).not.toBe(true);
    expect(mac.port.park).toHaveBeenCalledTimes(parks);
    expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
    expect(mac.link).not.toHaveBeenCalled();
    mac.service.dispose();
  });

  it("adds a Mac with its own account-less Opensteer to the account's, keeping that one's files and never starting it again", async () => {
    const cloud = deployment({
      name: "Cloud Computer",
      source: "account",
    });
    const mac = mainComputer({ deployments: [cloud] });
    await mac.start();
    expect(mac.service.snapshot().mainComputer?.here).toBe("unlinked");
    const result = await mac.service.addThisMac(cloud.id);
    expect(mac.marks()).toMatchObject({ deploymentId: mac.here, retired: true });
    expect(mac.port.park).toHaveBeenCalledTimes(1);
    expect(mac.link).not.toHaveBeenCalled();
    expect(result).toEqual({ opened: true });
    expect(mac.fixture.select).toHaveBeenCalledWith(cloud.id);
    const snapshot = mac.service.snapshot();
    expect(snapshot.mainComputer?.here).toBe("none");
    expect(snapshot.personalSetup).toBeNull();
    mac.service.dispose();
  });

  it("offers Start new only to a Mac that isn't the main computer, and not while Opensteer moves here", async () => {
    const cloud = deployment({ name: "Cloud Computer", source: "account" });
    const listeners = new Set<() => void>();
    let move: ReturnType<NonNullable<DeploymentAccessPorts["moves"]>["move"]> = null;
    const offer = {
      deploymentId: cloud.id,
      computerName: "Studio Mac",
      computerKind: "mac" as const,
      lastSeenAt: "2026-12-01T09:00:00.000Z",
    };
    const moves: NonNullable<DeploymentAccessPorts["moves"]> = {
      startNewOffer: () => offer,
      move: () => move,
      notice: () => ({ kind: "moved-away", computerName: "Studio Mac" }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const mac = mainComputer({ deployments: [cloud], moves });
    await mac.start();
    expect(mac.service.snapshot().mainComputer).toMatchObject({
      here: "unlinked",
      startNew: offer,
      move: null,
      notice: { kind: "moved-away", computerName: "Studio Mac" },
    });

    move = { kind: "change", step: "fetching", until: null, problem: null };
    for (const listener of listeners) listener();
    expect(mac.service.snapshot().mainComputer).toMatchObject({ startNew: null, move });
    expect(mac.service.snapshot().mainComputer?.restore).toBeUndefined();
    mac.service.dispose();

    const main = mainComputer({ moves: { ...moves, move: () => null } });
    await main.start();
    expect(main.service.snapshot().mainComputer).toMatchObject({ here: "main", startNew: null });
    main.service.dispose();
  });

  it("offers the way on from what it kept as soon as Opensteer moved away, without being opened again", async () => {
    const offer = {
      deploymentId: createId("deployment"),
      computerName: "Cloud Computer",
      computerKind: "cloud-computer" as const,
      lastSeenAt: "2026-12-01T09:00:00.000Z",
      keptFrom: "2026-12-01T08:00:00.000Z",
    };
    const mac = mainComputer({
      moves: {
        startNewOffer: () => offer,
        move: () => null,
        notice: () => null,
        subscribe: () => () => undefined,
      },
    });
    await mac.start();
    const none = { ...personalStatus, deploymentId: null, state: "stopped" as const };
    // Its record can't be read, or is still there: it stays the main computer.
    for (const unreadable of [true, false]) {
      if (unreadable) mac.port.localHome.mockRejectedValueOnce(new Error("Unreadable"));
      mac.fixture.emitPersonal(none);
      await settle();
      expect(mac.service.snapshot().mainComputer).toMatchObject({ here: "main", startNew: null });
    }
    mac.port.localHome.mockResolvedValue(null as never);
    mac.fixture.emitPersonal(none);
    await settle();
    expect(mac.service.snapshot().mainComputer).toMatchObject({ here: "none", startNew: offer });
    mac.service.dispose();
  });

  it("holds off Add through a former main computer's handoff until membership has been read", async () => {
    const cloud = deployment({ name: "Cloud Computer", source: "account" });
    const mac = mainComputer({ deployments: [cloud], personal: personalStatus });
    mac.port.localHome.mockResolvedValue(null as never);
    await mac.start();
    const seen: boolean[] = [];
    mac.service.subscribe(({ mainComputer }) =>
      seen.push(!!(mainComputer?.handoff || mainComputer?.joined)),
    );
    const carry = vi.fn(async () => {
      expect(mac.service.snapshot().mainComputer?.handoff).toBe("pending");
      mac.fixture.emitJoined([cloud.id]);
    });
    await Promise.all([mac.service.handoff(cloud.id, carry), mac.service.handoff(cloud.id, carry)]);
    expect(carry).toHaveBeenCalledOnce();
    expect(mac.service.snapshot().mainComputer?.handoff).toBeUndefined();
    expect(mac.service.snapshot().mainComputer?.joined).toBe(true);
    expect(seen).not.toContain(false);
    mac.service.dispose();
  });

  it("still hands over while no list names a place, neither this computer nor the other", async () => {
    const here = {
      ...deployment({ onThisComputer: true, source: "this-device" }),
      key: "owner:here",
    };
    const mac = mainComputer({ deployments: [here], personal: readyPersonalStatus });
    mac.port.localHome.mockResolvedValue(null as never);
    await mac.start();
    await mac.service.handoff(here.id, async () => {
      mac.fixture.replaceCatalog({ deployments: [], selectedDeploymentId: null });
      mac.fixture.emitPersonal({ ...personalStatus, deploymentId: null, state: "stopped" });
      await settle();
      expect(mac.service.snapshot()).toMatchObject({
        deployments: [],
        mainComputer: { elsewhere: null, handoff: "pending" },
      });
      mac.fixture.emitJoined([here.id]);
    });
    expect(mac.service.snapshot().mainComputer?.handoff).toBeUndefined();
    mac.service.dispose();
  });

  it("opens the window again on the computer Opensteer moved away from", async () => {
    const elsewhere = deployment({ source: "account" });
    const here = {
      ...deployment({ id: elsewhere.id, onThisComputer: true, source: "this-device" }),
      key: "owner:here",
    };
    const other = deployment({ source: "account" });
    const ready = { ...readyPersonalStatus, deploymentId: here.id };
    for (const meanwhile of ["nothing", "chose another", "kept apart"] as const) {
      const mac = mainComputer({
        deployments: [here, other],
        personal: ready,
      });
      await mac.start();
      await mac.service.select(here.id);
      await settle();
      const status = () =>
        mac.service.snapshot().deployments.find(({ id }) => id === here.id)?.status;
      expect(status()).toBe("connected");
      await mac.service.handoff(here.id, async () => {
        // Its Host stops, and only then the account lists the place where it runs now.
        for (const place of [{ ...here, access: null, key: null }, elsewhere]) {
          mac.fixture.replaceCatalog({
            deployments: [place, other],
            selectedDeploymentId: here.id,
          });
          mac.fixture.emitPersonal({ ...ready, canStart: true, state: "stopped", step: null });
          await settle();
        }
        expect(status()).toBe("idle");
        if (meanwhile === "chose another") await mac.service.select(other.id);
        if (meanwhile !== "kept apart") mac.fixture.emitJoined([here.id]);
      });
      await settle();
      expect(status()).toBe(meanwhile === "nothing" ? "connected" : "idle");
      mac.service.dispose();
    }
  });

  it("keeps Add away when a newer membership read overtakes the handoff", async () => {
    const cloud = deployment({ name: "Cloud Computer", source: "account" });
    const mac = mainComputer({ deployments: [cloud], personal: personalStatus });
    mac.port.localHome.mockResolvedValue(null as never);
    await mac.start();
    const first = Promise.withResolvers<ReadonlySet<string>>();
    const next = Promise.withResolvers<ReadonlySet<string>>();
    const read = vi
      .spyOn(mac.fixture.ports.devices, "joinedDeploymentIds")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(next.promise);
    const finished = mac.service.handoff(cloud.id, async () => undefined);
    await settle();
    expect(read).toHaveBeenCalledOnce();
    mac.fixture.emitJoined([cloud.id]);
    first.resolve(new Set());
    await settle();
    expect(mac.service.snapshot().mainComputer?.handoff).toBe("pending");
    next.resolve(new Set([cloud.id]));
    await finished;
    expect(mac.service.snapshot().mainComputer?.joined).toBe(true);
    mac.service.dispose();
  });

  it("does not offer Add from an earlier empty list if membership cannot be read after handoff", async () => {
    const cloud = deployment({ name: "Cloud Computer", source: "account" });
    const mac = mainComputer({ deployments: [cloud], personal: personalStatus });
    mac.port.localHome.mockResolvedValue(null as never);
    await mac.start();
    expect(mac.service.snapshot().mainComputer?.joined).toBeUndefined();
    const seen: boolean[] = [];
    mac.service.subscribe(({ mainComputer }) =>
      seen.push(!!(mainComputer?.handoff || mainComputer?.joined)),
    );
    vi.spyOn(mac.fixture.ports.devices, "joinedDeploymentIds").mockRejectedValueOnce(
      new Error("Cannot read membership"),
    );
    await mac.service.handoff(cloud.id, async () => undefined);
    expect(mac.service.snapshot().mainComputer?.handoff).toBe("failed");
    mac.fixture.emitJoined([cloud.id]);
    await settle();
    expect(mac.service.snapshot().mainComputer?.joined).toBe(true);
    expect(mac.service.snapshot().mainComputer?.handoff).toBeUndefined();
    expect(seen).not.toContain(false);
    mac.service.dispose();
  });

  it("allows a successful empty read when the old identity was kept apart", async () => {
    const cloud = deployment({ name: "Cloud Computer", source: "account" });
    const mac = mainComputer({ deployments: [cloud], personal: personalStatus });
    mac.port.localHome.mockResolvedValue(null as never);
    await mac.start();
    await mac.service.handoff(cloud.id, async () => undefined);
    const standing = mac.service.snapshot().mainComputer;
    expect(standing?.handoff).toBeUndefined();
    expect(standing?.joined).toBeUndefined();
    mac.service.dispose();
  });

  it("keeps a failed copy distinct from a new computer, and lets the handoff retry", async () => {
    const cloud = deployment({ name: "Cloud Computer", source: "account" });
    const mac = mainComputer({ deployments: [cloud], personal: personalStatus });
    mac.port.localHome.mockResolvedValue(null as never);
    await mac.start();
    await expect(
      mac.service.handoff(cloud.id, async () => {
        throw new Error("Disk full");
      }),
    ).rejects.toThrow("Disk full");
    expect(mac.service.snapshot().mainComputer?.handoff).toBe("failed");
    // An authoritative membership update also clears the error without another Add.
    mac.fixture.emitJoined([cloud.id]);
    await settle();
    expect(mac.service.snapshot().mainComputer?.handoff).toBeUndefined();
    await mac.service.handoff(cloud.id, async () => mac.fixture.emitJoined([cloud.id]));
    expect(mac.service.snapshot().mainComputer?.handoff).toBeUndefined();
    expect(mac.service.snapshot().mainComputer?.joined).toBe(true);
    mac.service.dispose();
  });

  it("sets up a new Opensteer after Start new exactly as on a first Mac, leaving the old one's things", async () => {
    const cloud = deployment({ name: "Cloud Computer", source: "account" });
    const listeners = new Set<() => void>();
    let offer: ReturnType<NonNullable<DeploymentAccessPorts["moves"]>["startNewOffer"]> = {
      deploymentId: cloud.id,
      computerName: "Studio Mac",
      lastSeenAt: "2026-12-01T09:00:00.000Z",
    };
    const moves: NonNullable<DeploymentAccessPorts["moves"]> = {
      startNewOffer: () => offer,
      move: () => null,
      notice: () => null,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    // A Mac that was one of the old Opensteer's devices, with nothing of its own.
    const mac = mainComputer({ deployments: [cloud], moves, personal: personalStatus });
    mac.port.localHome.mockResolvedValue(null as never);
    mac.fixture.emitJoined([cloud.id]);
    await mac.start();
    expect(mac.service.snapshot().mainComputer).toMatchObject({
      here: "none",
      elsewhere: { deploymentId: cloud.id },
      joined: true,
      startNew: offer,
    });

    // Start new: the account forgets the old Opensteer, and its list says so.
    offer = null;
    mac.fixture.emitCatalog({ deployments: [], selectedDeploymentId: null });
    for (const listener of listeners) listener();
    await settle();
    const after = mac.service.snapshot();
    expect(after.mainComputer).toMatchObject({ here: "none", elsewhere: null, startNew: null });
    expect(after.mainComputer?.joined).toBeUndefined();
    expect(after.personalSetup).toMatchObject({
      canStart: true,
      deploymentId: null,
      state: "stopped",
    });
    await mac.service.createPersonalDeployment({ name: "Studio Mac" });
    expect(mac.fixture.ports.personal.start).toHaveBeenCalledExactlyOnceWith({
      name: "Studio Mac",
    });
    // Nothing of the old Opensteer was removed on the way.
    expect(mac.port.park).not.toHaveBeenCalled();
    expect(mac.port.releaseLease).not.toHaveBeenCalled();
    mac.service.dispose();
  });

  it("refuses adding this Mac while it is the account's main computer", async () => {
    const mac = mainComputer();
    await mac.start();
    await expect(mac.service.addThisMac(createId("deployment"))).rejects.toThrow();
    expect(mac.port.park).not.toHaveBeenCalled();
    mac.service.dispose();
  });

  it("keeps every Opensteer of a legacy account with several listed, and names none: the person chooses", async () => {
    const older = deployment({
      lastUsedAt: "2026-01-01T00:00:00.000Z",
      name: "Old Mac",
      source: "account",
    });
    const newer = deployment({
      lastUsedAt: "2026-09-01T00:00:00.000Z",
      name: "Studio",
      source: "account",
    });
    const mac = mainComputer({ deployments: [older, newer] });
    await mac.start();
    const snapshot = mac.service.snapshot();
    expect(snapshot.deployments.map(({ id }) => id)).toEqual(
      expect.arrayContaining([older.id, newer.id]),
    );
    expect(snapshot.mainComputer).toMatchObject({ choose: true, elsewhere: null });
    expect(mac.link).not.toHaveBeenCalled();
    mac.service.dispose();
  });

  describe("Sign out on the main computer", () => {
    const signedOutState = (): DesktopAccountAuthState => ({
      account: { available: true, detail: null, identity: null, status: "signed-out" },
      schemaVersion: 2,
    });

    it("releases the main computer and allows another attempt when a worker fails to pause", async () => {
      const release = vi.fn();
      const suspend = vi.fn(async () => release).mockRejectedValueOnce(new Error("Move failed"));
      const mac = mainComputer({
        moves: {
          startNewOffer: () => null,
          move: () => null,
          notice: () => null,
          subscribe: () => () => undefined,
          suspend,
        },
      });
      await mac.start();
      await expect(mac.service.signOut()).rejects.toThrow("Move failed");
      expect(mac.port.park).not.toHaveBeenCalled();
      expect(mac.fixture.signOut).not.toHaveBeenCalled();
      mac.fixture.signOut.mockResolvedValue(signedOutState());
      await mac.service.signOut();
      expect(release).toHaveBeenCalledOnce();
      expect(mac.service.snapshot().mainComputer?.here).toBe("parked");
      mac.fixture.emitAccount(signedInAccount(ada));
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.fixture.ports.personal.start).toHaveBeenCalledOnce();
      mac.service.dispose();
    });

    it("doesn’t sign out a different account that appeared while waiting to stop", async () => {
      const mac = mainComputer();
      await mac.start();
      const signingOut = mac.service.signOut();
      mac.fixture.emitAccount(signedInAccount(bea));
      await expect(signingOut).rejects.toThrow();
      expect(mac.fixture.signOut).not.toHaveBeenCalled();
      // Bea is signed in now, so Ada's Opensteer stops, kept for Ada: never a sign-out of Bea.
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.port.park).toHaveBeenCalledOnce();
      expect(mac.marks()?.parked).toEqual(ada);
      mac.service.dispose();
    });

    it("keeps the host stopped when device cleanup fails after the live account disappeared", async () => {
      const mac = mainComputer();
      await mac.start();
      const cleanup = deferred<DesktopAccountAuthState>();
      mac.fixture.signOut.mockImplementationOnce(async () => {
        mac.fixture.emitAccount(signedOutState());
        return cleanup.promise;
      });
      const first = mac.service.signOut();
      await vi.waitFor(() => expect(mac.service.snapshot().signOutState).toBe("finishing"));
      expect(mac.service.snapshot().account.status).toBe("signed-out");
      await expect(mac.service.signIn()).rejects.toThrow();
      cleanup.reject(new Error("Could not leave the device"));
      await expect(first).rejects.toThrow("Could not leave");
      expect(mac.service.snapshot().signOutState).toBe("incomplete");
      expect(mac.marks()?.parked).toEqual({ ...ada, signingOut: true });
      mac.fixture.signOut.mockResolvedValueOnce(signedOutState());
      await mac.service.signOut();
      expect(mac.port.park).toHaveBeenCalledOnce();
      expect(mac.fixture.signOut).toHaveBeenCalledTimes(2);
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual(ada);
      expect(mac.service.snapshot().signOutState).toBeUndefined();
      expect(mac.service.snapshot().mainComputer?.here).toBe("parked");
      mac.service.dispose();
    });

    it("never starts what it is stopping while the Host is slow to stop, and keeps the mark", async () => {
      const mac = mainComputer();
      await mac.start();
      expect(mac.service.snapshot().mainComputer?.here).toBe("main");
      const stopping = deferred<undefined>();
      mac.port.park.mockImplementation(() => stopping.promise);
      mac.fixture.signOut.mockImplementation(async () => {
        mac.fixture.emitAccount(signedOutState());
        return signedOutState();
      });
      const signingOut = mac.service.signOut();
      await vi.waitFor(() => expect(mac.port.park).toHaveBeenCalledTimes(1));
      await expect(mac.service.cancel()).rejects.toThrow();
      expect(
        mac.service.snapshot().deployments.every((row) => !row.availableActions.includes("cancel")),
      ).toBe(true);
      const secondClick = mac.service.signOut();
      // Everything that nudges the reconciler while the stop is out: snapshots, the network,
      // a wake. None of them may start it again or clear the mark.
      mac.service.networkChanged();
      mac.service.wake();
      mac.fixture.emitCatalog({ deployments: [], selectedDeploymentId: null });
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual({ ...ada, signingOut: true });
      stopping.resolve(undefined);
      await Promise.all([signingOut, secondClick]);
      expect(mac.port.park).toHaveBeenCalledOnce();
      expect(mac.fixture.signOut).toHaveBeenCalledOnce();
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual(ada);
      expect(mac.service.snapshot().mainComputer?.here).toBe("parked");
      mac.service.dispose();
    });

    it("never starts what it stopped while the account's sign-out is slow", async () => {
      const mac = mainComputer();
      await mac.start();
      const signingOutOfAccount = deferred<DesktopAccountAuthState>();
      mac.fixture.signOut.mockImplementation(() => signingOutOfAccount.promise);
      const signingOut = mac.service.signOut();
      await vi.waitFor(() => expect(mac.fixture.signOut).toHaveBeenCalledTimes(1));
      mac.service.networkChanged();
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual({ ...ada, signingOut: true });
      signingOutOfAccount.resolve(signedOutState());
      await signingOut;
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual(ada);
      mac.service.dispose();
    });

    it("waits for a start the reconciler had already begun, then stops it", async () => {
      // Parked by this account and signed in again: the reconciler is starting it when the
      // person signs out once more.
      const mac = mainComputer({
        link: "linked",
        marks: marksFor(readyPersonalStatus.deploymentId, {
          owner: { email: null, ...ada },
          parked: ada,
        }),
      });
      const starting = deferred<typeof readyPersonalStatus>();
      const start = vi.mocked(mac.fixture.ports.personal.start);
      const order: string[] = [];
      start.mockImplementation(async () => {
        order.push("start");
        const status = await starting.promise;
        order.push("started");
        return status;
      });
      mac.port.park.mockImplementation(async () => {
        order.push("park");
      });
      await mac.service.initialize();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      const signingOut = mac.service.signOut();
      await settle();
      expect(mac.port.park).not.toHaveBeenCalled();
      starting.resolve(readyPersonalStatus);
      await signingOut;
      await settle();
      await mac.service.mainComputerSettled();
      expect(order).toEqual(["start", "started", "park"]);
      expect(start).toHaveBeenCalledTimes(1);
      expect(mac.marks()?.parked).toEqual(ada);
      mac.service.dispose();
    });

    it("retries removing a saved sign-in without repeating the host shutdown", async () => {
      const mac = mainComputer();
      await mac.start();
      const retained = vi.fn(() => false).mockReturnValueOnce(true);
      Object.assign(mac.fixture.ports.account, { credentialRetained: retained });
      mac.fixture.signOut.mockResolvedValue(signedOutState());
      await expect(mac.service.signOut()).rejects.toThrow("saved sign-in");
      expect(mac.service.snapshot().signOutState).toBe("incomplete");
      expect(mac.marks()?.parked).toEqual({ ...ada, signingOut: true });
      await mac.service.signOut();
      expect(mac.port.park).toHaveBeenCalledOnce();
      expect(mac.marks()?.parked).toEqual(ada);
      expect(mac.service.snapshot().signOutState).toBeUndefined();
      mac.service.dispose();
    });

    it("whose saved credential stays on disk keeps the sign-out pending until a new sign-in here", async () => {
      const mac = mainComputer();
      await mac.start();
      Object.assign(mac.fixture.ports.account, { credentialRetained: () => true });
      mac.fixture.signOut.mockImplementation(async () => {
        mac.fixture.emitAccount(signedOutState());
        return signedOutState();
      });
      await expect(mac.service.signOut()).rejects.toThrow("saved sign-in");
      expect(mac.service.snapshot().signOutState).toBe("incomplete");
      await settle();
      await mac.service.mainComputerSettled();
      // A relaunch that restores the saved account finishes the sign-out instead of resuming.
      expect(mac.marks()?.parked).toEqual({ ...ada, signingOut: true });
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      // Only the person signing in here again releases it.
      await mac.service.signIn();
      mac.fixture.emitAccount(signedInAccount(ada));
      await settle();
      await mac.service.mainComputerSettled();
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.fixture.ports.personal.start).toHaveBeenCalledTimes(1);
      expect(mac.marks()?.parked).toBeNull();
      mac.service.dispose();
    });

    it("that fails at the account leaves it signed in, and Opensteer running again", async () => {
      const mac = mainComputer();
      await mac.start();
      mac.fixture.signOut.mockRejectedValue(new Error("The keychain refused."));
      await expect(mac.service.signOut()).rejects.toThrow("The keychain refused.");
      await settle();
      await mac.service.mainComputerSettled();
      // Still signed in as the account that parked it: the reconciler starts it again.
      expect(mac.port.park).toHaveBeenCalledTimes(1);
      expect(mac.fixture.ports.personal.start).toHaveBeenCalledTimes(1);
      expect(mac.marks()?.parked).toBeNull();
      expect(mac.service.snapshot().account.status).toBe("signed-in");
      mac.service.dispose();
    });

    it("that fails stopping the Host leaves it signed in, Opensteer running, and no sign-out pending", async () => {
      const mac = mainComputer();
      await mac.start();
      mac.port.park.mockRejectedValue(new Error("The Host didn't stop."));
      await expect(mac.service.signOut()).rejects.toThrow("The Host didn't stop.");
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.fixture.signOut).not.toHaveBeenCalled();
      expect(mac.fixture.ports.personal.start).toHaveBeenCalledTimes(1);
      expect(mac.marks()?.parked).toBeNull();
      mac.service.dispose();
    });

    it("interrupted before the account signed out is finished at the next launch, nothing started", async () => {
      // The app quit or crashed after the mark was written (before or after the Host stopped)
      // and before the account's sign-out: still signed in, Opensteer stopped.
      const here = readyPersonalStatus.deploymentId;
      const mac = mainComputer({
        link: "linked",
        marks: marksFor(here, {
          owner: { email: null, ...ada },
          parked: { ...ada, signingOut: true },
        }),
        personal: { ...personalStatus, deploymentId: here },
      });
      await mac.start();
      expect(mac.fixture.signOut).toHaveBeenCalledTimes(1);
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual(ada);
      expect(mac.service.snapshot().account.status).toBe("signed-out");
      expect(mac.service.snapshot().mainComputer?.here).toBe("parked");
      mac.service.dispose();
    });

    it("interrupted after the account signed out comes back signed out and stopped", async () => {
      const here = readyPersonalStatus.deploymentId;
      const mac = mainComputer({
        link: "linked",
        marks: marksFor(here, {
          owner: { email: null, ...ada },
          parked: { ...ada, signingOut: true },
        }),
        personal: { ...personalStatus, deploymentId: here },
        signedIn: null,
      });
      await mac.start();
      expect(mac.fixture.signOut).not.toHaveBeenCalled();
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual(ada);
      // The account that stopped it signing in starts it again, as after any Sign out.
      mac.fixture.emitAccount(signedInAccount(ada));
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.fixture.ports.personal.start).toHaveBeenCalledTimes(1);
      expect(mac.marks()?.parked).toBeNull();
      mac.service.dispose();
    });
  });

  describe("a Sign out interrupted, with the account's state unknown at launch", () => {
    const signedOutState = (): DesktopAccountAuthState => ({
      account: { available: true, detail: null, identity: null, status: "signed-out" },
      schemaVersion: 2,
    });

    /** Launched after a crash mid Sign out, with the keychain locked: who is signed in is unknown. */
    async function launchedLocked() {
      const here = readyPersonalStatus.deploymentId;
      const mac = mainComputer({
        link: "linked",
        marks: marksFor(here, {
          owner: { email: null, ...ada },
          parked: { ...ada, signingOut: true },
        }),
        personal: { ...personalStatus, deploymentId: here },
        reach: "connect",
      });
      mac.fixture.currentState.mockRejectedValue(new Error("The login keychain is locked."));
      await mac.start();
      return mac;
    }

    async function settled(mac: Awaited<ReturnType<typeof launchedLocked>>) {
      await settle();
      await mac.service.mainComputerSettled();
      await settle();
      await mac.service.mainComputerSettled();
    }

    it("signs nothing out, keeps the sign-out pending, and starts nothing", async () => {
      const mac = await launchedLocked();
      expect(mac.fixture.signOut).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual({ ...ada, signingOut: true });
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      mac.service.dispose();
    });

    it("finishes it once the keychain says the account that parked it is signed in", async () => {
      const mac = await launchedLocked();
      mac.fixture.emitAccount(signedInAccount(ada));
      await settled(mac);
      expect(mac.fixture.signOut).toHaveBeenCalledTimes(1);
      expect(mac.marks()?.parked).toEqual(ada);
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      mac.service.dispose();
    });

    it("drops it once the account is known to be signed out, still stopped", async () => {
      const mac = await launchedLocked();
      mac.fixture.emitAccount(signedOutState());
      await settled(mac);
      expect(mac.fixture.signOut).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual(ada);
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      mac.service.dispose();
    });

    it("drops it for a different account, keeping it parked for the one that parked it", async () => {
      const mac = await launchedLocked();
      mac.fixture.emitAccount(signedInAccount(bea));
      await settled(mac);
      expect(mac.fixture.signOut).not.toHaveBeenCalled();
      expect(mac.marks()?.parked).toEqual(ada);
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.service.snapshot().mainComputer?.here).toBe("other-account");
      mac.service.dispose();
    });

    it("never undoes a sign-in the person makes here afterwards: that account starts it", async () => {
      const mac = await launchedLocked();
      await mac.service.signIn();
      mac.fixture.emitAccount(signedInAccount(ada));
      await settled(mac);
      expect(mac.fixture.signOut).not.toHaveBeenCalled();
      expect(mac.fixture.ports.personal.start).toHaveBeenCalledTimes(1);
      expect(mac.marks()?.parked).toBeNull();
      mac.service.dispose();
    });
  });

  describe("Add this Mac", () => {
    const owned = (overrides: Parameters<typeof deployment>[0] = {}) =>
      deployment({
        name: "Cloud Computer",
        source: "account",
        ...overrides,
      });

    it("refuses an Opensteer that isn't one of the account's own elsewhere, changing nothing", async () => {
      const cloud = owned();
      const mac = mainComputer({ deployments: [cloud] });
      await mac.start();
      const stranger = createId("deployment");
      await expect(mac.service.addThisMac(stranger)).rejects.toBeInstanceOf(
        DeploymentAccessRefusal,
      );
      expect(mac.storedMarks()).toBeNull();
      expect(mac.port.park).not.toHaveBeenCalled();
      expect(mac.fixture.select).not.toHaveBeenCalled();
      expect(mac.service.snapshot().mainComputer?.here).toBe("unlinked");
      mac.service.dispose();
    });

    it("refuses while the account's list isn't known, changing nothing", async () => {
      const cloud = owned();
      const mac = mainComputer({ deployments: [cloud] });
      (
        mac.fixture.ports.directory.syncAccountDeployments as ReturnType<typeof vi.fn>
      ).mockRejectedValue(new Error("The account list could not be read."));
      await mac.start();
      await expect(mac.service.addThisMac(cloud.id)).rejects.toBeInstanceOf(
        DeploymentAccessRefusal,
      );
      expect(mac.storedMarks()).toBeNull();
      expect(mac.port.park).not.toHaveBeenCalled();
      mac.service.dispose();
    });

    it("keeps this Mac's Opensteer when opening the account's fails for a reason other than sleep", async () => {
      const cloud = owned();
      const mac = mainComputer({ deployments: [cloud] });
      await mac.start();
      mac.fixture.select.mockRejectedValueOnce(new Error("The catalog could not be written."));
      await expect(mac.service.addThisMac(cloud.id)).rejects.toThrow(
        "The catalog could not be written.",
      );
      expect(mac.storedMarks()).toBeNull();
      expect(mac.port.park).not.toHaveBeenCalled();
      expect(mac.service.snapshot().mainComputer?.here).toBe("unlinked");
      mac.service.dispose();
    });

    it("retires nothing when another account signs in while the account's Opensteer opens", async () => {
      const cloud = owned();
      const mac = mainComputer({ deployments: [cloud] });
      await mac.start();
      const opening = deferred<void>();
      const select = mac.fixture.select.getMockImplementation();
      mac.fixture.select.mockImplementationOnce(async (deploymentId: string) => {
        await opening.promise;
        return select!(deploymentId);
      });
      const adding = mac.service.addThisMac(cloud.id);
      await vi.waitFor(() => expect(mac.fixture.select).toHaveBeenCalledWith(cloud.id));
      mac.fixture.emitAccount(signedInAccount(bea));
      opening.resolve();
      await expect(adding).rejects.toThrow();
      // Never retired or stopped for Ada's add: it is Bea's to link now, as any account-less one.
      expect(mac.marks()?.retired ?? false).toBe(false);
      expect(mac.port.park).not.toHaveBeenCalled();
      mac.service.dispose();
    });

    describe("on a computer IT tied to a company", () => {
      const server = "https://opensteer.acme.example";
      const locked = (company: () => Promise<unknown>) =>
        new CompanyAttachRule({
          api: () => ({ "company.get": company }) as never,
          folder: async () => ({
            kind: "files",
            revision: "r",
            files: { "settings.json": JSON.stringify({ company: server }) },
            secrets: {},
          }),
          own: async () => null,
        });
      const answers = (company: unknown) => async () => ({ ok: true, data: { company } });
      const asleep = { connect: { livenessExpiresAt: null } } as const;
      const refusal = expect.objectContaining({
        words:
          "This computer belongs to the company at opensteer.acme.example, so it can only use an Opensteer that joined it.",
        stands: true,
      });

      it.each([
        ["awake, without a company", {}, answers(null), refusal],
        [
          "awake, of another company",
          {},
          answers({ server: "https://x.example", joined: true }),
          refusal,
        ],
        ["asleep, so that it can't say", asleep, vi.fn().mockRejectedValue(new Error()), undefined],
      ])("changes nothing here for one %s", async (_, overrides, company, expected) => {
        const cloud = owned(overrides);
        const mac = mainComputer({ company: locked(company), deployments: [cloud] });
        await mac.start();
        const before = mac.service.snapshot();
        const closed = vi.mocked(mac.fixture.ports.hostSession.closeCurrent).mock.calls.length;
        const refused: unknown = await mac.service.addThisMac(cloud.id).catch((error) => error);
        expect(refused).toBeInstanceOf(DeploymentAccessRefusal);
        expect(refused).toEqual(
          expected ??
            expect.objectContaining({
              words: expect.stringContaining("Cloud Computer can’t say right now"),
              stands: false,
            }),
        );
        await mac.service.mainComputerSettled();
        // The old Opensteer runs on as it was: not marked, stopped, closed, linked or left.
        expect(mac.storedMarks()).toBeNull();
        expect(mac.port.park).not.toHaveBeenCalled();
        expect(mac.link).not.toHaveBeenCalled();
        expect(mac.fixture.select).not.toHaveBeenCalled();
        expect(mac.fixture.ports.hostSession.closeCurrent).toHaveBeenCalledTimes(closed);
        const { revision: _before, ...was } = before;
        const { revision: _after, ...is } = mac.service.snapshot();
        expect(is).toEqual(was);
        expect(is.mainComputer?.here).toBe("unlinked");
        mac.service.dispose();
      });

      it("asks first, then leaves the old one stopped for one that joined the company", async () => {
        const cloud = owned();
        const answer = deferred<unknown>();
        const mac = mainComputer({
          company: locked(() => answer.promise as Promise<unknown>),
          deployments: [cloud],
        });
        await mac.start();
        const adding = mac.service.addThisMac(cloud.id);
        await settle();
        expect(mac.storedMarks()).toBeNull();
        expect(mac.fixture.select).not.toHaveBeenCalled();
        answer.resolve({ ok: true, data: { company: { server, joined: true } } });
        await expect(adding).resolves.toEqual({ opened: true });
        expect(mac.marks()).toMatchObject({ deploymentId: mac.here, retired: true });
        mac.service.dispose();
      });
    });

    it("retires this Mac's Opensteer for the account's one asleep, which opens once it answers", async () => {
      const cloud = owned({ connect: { livenessExpiresAt: null } });
      const mac = mainComputer({ deployments: [cloud] });
      await mac.start();
      await expect(mac.service.addThisMac(cloud.id)).resolves.toEqual({ opened: false });
      expect(mac.marks()).toMatchObject({ deploymentId: mac.here, retired: true });
      expect(mac.port.park).toHaveBeenCalledTimes(1);
      expect(mac.fixture.select).not.toHaveBeenCalled();
      mac.service.dispose();
    });
  });

  it("never records a refusal for an account that signed in after the link was tried", async () => {
    const mac = mainComputer();
    const tried = deferred<DesktopPersonalAccountLinkStatus>();
    mac.link.mockImplementationOnce(() => tried.promise);
    await mac.service.initialize();
    mac.service.wake();
    await vi.waitFor(() => expect(mac.link).toHaveBeenCalledTimes(1));
    // Ada signs out (the sign-in ended), and Bea signs in, while Ada's link is out.
    mac.fixture.emitAccount(expiredAccount());
    mac.fixture.emitAccount(signedInAccount(bea));
    tried.reject(refusal());
    await settle();
    await mac.service.mainComputerSettled();
    await settle();
    await mac.service.mainComputerSettled();
    const standing = mac.service.snapshot().mainComputer;
    expect(standing?.elsewhere).toBeNull();
    // Bea's own list is read and her link is tried: Ada's refusal said nothing about her.
    expect(mac.link).toHaveBeenCalledTimes(2);
    mac.service.dispose();
  });

  it("treats a list read whose catalog projection failed as unknown, and links nothing", async () => {
    const cloud = deployment({ name: "Cloud Computer", source: "account" });
    const mac = mainComputer();
    // The directory sync finds the account's Opensteer elsewhere, but the catalog read that
    // would project it fails: the old, empty catalog must not read as "nothing elsewhere".
    let catalogBroken = false;
    let catalogFixed = false;
    const sync = vi.mocked(mac.fixture.ports.directory.syncAccountDeployments);
    sync.mockImplementation(async () => {
      mac.fixture.replaceCatalog({ deployments: [cloud], selectedDeploymentId: null });
      catalogBroken = !catalogFixed;
      return {
        changed: true,
        destination: listedDestination([cloud], [], 0),
        owned: [],
        unavailable: [],
      };
    });
    const read = mac.fixture.readCatalog.getMockImplementation()!;
    mac.fixture.readCatalog.mockImplementation(async () => {
      if (catalogBroken) throw new Error("The catalog could not be read.");
      return read();
    });
    await mac.start();
    expect(mac.link).not.toHaveBeenCalled();
    expect(mac.service.snapshot().mainComputer?.accountKnown).toBe(false);
    // It asks again, with backoff, and the list read once the catalog reads is known.
    expect(mac.timers.length).toBeGreaterThan(0);
    catalogFixed = true;
    catalogBroken = false;
    mac.timers.at(-1)!.run();
    await vi.waitFor(() =>
      expect(mac.service.snapshot().mainComputer).toMatchObject({
        accountKnown: true,
        elsewhere: { deploymentId: cloud.id, name: "Cloud Computer" },
      }),
    );
    await mac.service.mainComputerSettled();
    expect(mac.link).not.toHaveBeenCalled();
    mac.service.dispose();
  });

  it("never counts a list read for the account before as this account's", async () => {
    const mac = mainComputer({ link: "unlinked" });
    await mac.start();
    expect(mac.service.snapshot().mainComputer?.accountKnown).toBe(true);
    const sync = vi.mocked(mac.fixture.ports.directory.syncAccountDeployments);
    const reading = deferred<{
      changed: boolean;
      destination: null;
      owned: string[];
      unavailable: DeploymentAccessUnavailable[];
    }>();
    sync.mockImplementation(() => reading.promise);
    mac.fixture.emitAccount(signedInAccount(bea));
    await settle();
    expect(mac.service.snapshot().mainComputer?.accountKnown).toBe(false);
    reading.resolve({ changed: true, destination: null, owned: [], unavailable: [] });
    await settle();
    await mac.service.mainComputerSettled();
    expect(mac.service.snapshot().mainComputer?.accountKnown).toBe(true);
    mac.service.dispose();
  });

  describe("with a marks file that can't be read", () => {
    /** This Mac's own Opensteer as the catalog lists it, as the account's list names it. */
    const listedHere = (owner: { readonly issuer: string; readonly subject: string }) =>
      deployment({
        accountOwner: owner,
        id: readyPersonalStatus.deploymentId,
        name: "Studio Mac",
        onThisComputer: true,
        source: "this-device",
      });

    it("starts nothing for a different account signing in, and leaves the file as it is", async () => {
      const here = readyPersonalStatus.deploymentId;
      const mac = mainComputer({
        deployments: [listedHere(ada)],
        link: "linked",
        marks: "unreadable",
        personal: { ...personalStatus, deploymentId: here },
        reach: "connect",
        signedIn: null,
      });
      await mac.start();
      expect(mac.service.snapshot().mainComputer?.here).toBe("parked");
      mac.fixture.emitAccount(signedInAccount(bea));
      await settle();
      await mac.service.mainComputerSettled();
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.service.snapshot().mainComputer).toMatchObject({
        accountKnown: true,
        here: "other-account",
      });
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.port.marks.write).not.toHaveBeenCalled();
      expect(mac.storedMarks()).toBe("unreadable");
      expect(mac.link).not.toHaveBeenCalled();
      mac.service.dispose();
    });

    it("starts it for the account whose list names it, and records that account as its owner", async () => {
      const here = readyPersonalStatus.deploymentId;
      const mac = mainComputer({
        link: "linked",
        marks: "unreadable",
        // The Account's own list says so; this Mac's row in the catalog never does.
        owned: [here],
        personal: { ...personalStatus, deploymentId: here },
        reach: "connect",
        signedIn: null,
      });
      await mac.start();
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.storedMarks()).toBe("unreadable");
      mac.fixture.emitAccount(signedInAccount(ada));
      await settle();
      await mac.service.mainComputerSettled();
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.fixture.ports.personal.start).toHaveBeenCalledTimes(1);
      expect(mac.marks()).toEqual(marksFor(here, { owner: { email: null, ...ada } }));
      // Its Host answers: it is Ada's, as the account's list said.
      mac.fixture.emitPersonal(readyPersonalStatus);
      await settle();
      await mac.service.mainComputerSettled();
      expect(mac.service.snapshot().mainComputer?.here).toBe("main");
      expect(mac.link).not.toHaveBeenCalled();
      mac.service.dispose();
    });

    it("stays stopped while the account's list can't be read, writing nothing", async () => {
      const here = readyPersonalStatus.deploymentId;
      const mac = mainComputer({
        deployments: [listedHere(ada)],
        link: "linked",
        marks: "unreadable",
        personal: { ...personalStatus, deploymentId: here },
        reach: "connect",
      });
      mac.fixture.network.online = false;
      (
        mac.fixture.ports.directory.syncAccountDeployments as ReturnType<typeof vi.fn>
      ).mockRejectedValue(new Error("The account list could not be read offline."));
      await mac.start();
      expect(mac.service.snapshot().mainComputer).toMatchObject({
        accountKnown: false,
        here: "parked",
      });
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      expect(mac.port.marks.write).not.toHaveBeenCalled();
      expect(mac.storedMarks()).toBe("unreadable");
      mac.service.dispose();
    });

    it("reads a store that fails to answer as unreadable, never as no marks", async () => {
      const here = readyPersonalStatus.deploymentId;
      const mac = mainComputer({
        personal: { ...personalStatus, deploymentId: here },
        signedIn: null,
      });
      mac.port.marks.read.mockRejectedValue(new Error("The disk didn't answer."));
      await mac.start();
      expect(mac.service.snapshot().mainComputer?.here).toBe("parked");
      expect(mac.fixture.ports.personal.start).not.toHaveBeenCalled();
      mac.service.dispose();
    });
  });
});
