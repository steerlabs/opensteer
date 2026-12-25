import { renameSync } from "node:fs";
import path from "node:path";
import { RemoteAccessHelperUnavailableError } from "../releases/cloudflared-release.js";
import { remoteAccessFailureDetail } from "./remote-administration-executor.js";
import { createId } from "@opensteer/core";
import {
  ConnectOperationIdSchema,
  PersonalHostAccessRouteEnvelopeSchema,
  type ConnectCredentialResponse,
  type PersonalHostAccessRouteEnvelope,
  type RevokeConnectRequest,
} from "@opensteer/control-plane-protocol";
import { hostKeyFingerprint } from "@opensteer/deployment-authority";
import {
  PersonalRemoteAccessStatusSchema,
  type PersonalRemoteAccessStatus,
} from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testConnectors } from "../supervisor/cloudflared-connector-test-support.js";
import {
  PersonalHostConnectOrchestrator,
  PersonalHostConnectTeardownCoordinator,
} from "../supervisor/personal-host-connect-orchestrator.js";
import type { DesktopConnectCredentialState } from "../secrets/connect-credential-store.js";
import { DesktopPersonalAccountMutationCoordinator } from "../account/personal-account-mutation.js";
import {
  DesktopPersonalRemoteAccessService,
  type PersonalHostConnectComponents,
} from "./personal-remote-access.js";
import { DesktopPersonalHostRemoteAdapter } from "../supervisor/personal-host-remote-adapter.js";
import {
  type PersonalHostConnectProjection,
  type PersonalHostRuntimeRecord,
} from "../supervisor/personal-host-runtime.js";
import { testPersonalHostRuntime } from "../supervisor/personal-host-runtime-test-support.js";

describe("DesktopPersonalRemoteAccessService", () => {
  it("lets the turn-on through while a missing tunnel helper keeps failing, and says so plainly", async () => {
    const fixture = remoteAccessFixture();
    const missing = new RemoteAccessHelperUnavailableError(
      new Error("ENOENT: no such file or directory, lstat '/x/resources/cloudflared/release.json'"),
    );
    const service = new DesktopPersonalRemoteAccessService({
      connectFactory: () => {
        throw missing;
      },
      host: fixture.host,
      runtime: { current: async () => fixture.runtime },
    });
    // In the background, bringing Remote access up fails, again and again.
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(service.initialize()).rejects.toBe(missing);
    // The turn-on still gets its turn, and ends in one sentence a person can act on.
    const turningOn = service.configure({ mode: "connect", privateOrigin: null });
    await expect(turningOn).rejects.toBe(missing);
    const said = await turningOn.catch((error: unknown) => remoteAccessFailureDetail(error));
    expect(said).toBe(
      "Opensteer can’t connect because part of it is missing or damaged on this Mac. Reinstall Opensteer, then sign in again.",
    );
    expect(said).not.toMatch(/ENOENT|release\.json|\//u);
  });

  it("cleans up a failed share that may have applied during this run", async () => {
    const fixture = remoteAccessFixture();
    let handler = false;
    const service = new DesktopPersonalRemoteAccessService({
      connectFactory: () => ({ management: null, teardown: teardownSpy([]) }),
      host: fixture.host,
      runtime: { current: async () => fixture.runtime },
      tailscale: {
        share: async () => {
          handler = true;
          return { ok: false, reason: "failed", message: "Lost answer" };
        },
        reconcile: async ({ authoritative, routeOrigin }) => {
          expect(authoritative).toBe(false);
          if (routeOrigin === null) handler = false;
        },
        status: async () => ({ state: "not-installed" }),
        stop: async () => undefined,
      },
    });
    try {
      expect(await service.shareOverTailscale()).toMatchObject({ ok: false });
      expect(handler).toBe(false);
    } finally {
      await service.shutdown();
    }
  });

  it("requires an Account link established on the signing-in device without opening desktop sign-in", async () => {
    const fixture = remoteAccessFixture();
    fixture.host.accountLinked = false;
    await expect(
      fixture.service.configure({ mode: "connect", privateOrigin: null }),
    ).rejects.toThrow("Sign in to your Opensteer account first.");
    expect(fixture.events).toEqual([]);
  });

  it("moves a Host left on a private network to the account's route", async () => {
    const fixture = remoteAccessFixture();
    await fixture.host.configureConnectPrivate("https://studio.tail2f9.ts.net");
    const result = await fixture.service.configure({ mode: "connect", privateOrigin: null });
    expect(result.mode).toBe("connect");
    expect(fixture.host.routeHistory.map(({ kind }) => kind)).toEqual(["private", "connect"]);
  });

  it("commits Host Off before revoking the external Connect resource", async () => {
    const fixture = remoteAccessFixture();
    await fixture.service.configure({ mode: "connect", privateOrigin: null });
    fixture.events.splice(0);

    const result = await fixture.service.configure({ mode: "off", privateOrigin: null });

    expect(fixture.events).toEqual(["host:disable:connect:2", "connect:disable:74"]);
    expect(result).toMatchObject({ generation: 2, mode: "off", phase: "off" });
  });

  it("commits Host Off before reconciling stale Connect teardown while already Off", async () => {
    const fixture = remoteAccessFixture();
    const service = initializationService(fixture, {
      management: null,
      teardown: teardownSpy(fixture.events),
    });

    await expect(service.configure({ mode: "off", privateOrigin: null })).resolves.toMatchObject({
      mode: "off",
      phase: "off",
    });
    expect(fixture.events).toEqual(["host:disable:off:1", "teardown:if-present"]);
  });

  it("quiesces management before re-committing Host Off and reconciling teardown", async () => {
    const fixture = remoteAccessFixture();
    const service = initializationService(fixture, {
      management: {
        quiesce: async () => {
          fixture.events.push("management:quiesce");
          fixture.host.commitConnect();
        },
      } as never,
      teardown: teardownSpy(fixture.events),
    });

    await expect(service.configure({ mode: "off", privateOrigin: null })).resolves.toMatchObject({
      mode: "off",
      phase: "off",
    });
    expect(fixture.events).toEqual([
      "management:quiesce",
      "host:connect:1",
      "host:disable:connect:2",
      "teardown:if-present",
    ]);
  });

  it("keeps Host Off and retries stale teardown after a cleanup failure", async () => {
    const fixture = remoteAccessFixture();
    let attempt = 0;
    const service = initializationService(fixture, {
      management: null,
      teardown: {
        reconcileIfPresent: async () => {
          attempt += 1;
          fixture.events.push(`teardown:attempt:${attempt}`);
          if (attempt === 1) throw new Error("The revoke response was lost.");
          return true;
        },
        stopConnector: async () => undefined,
      } as never,
    });

    await expect(service.configure({ mode: "off", privateOrigin: null })).rejects.toThrow(
      /response was lost/u,
    );
    await expect(fixture.host.status()).resolves.toMatchObject({ mode: "off" });
    expect(service.status).toMatchObject({ mode: "off", phase: "error", retryable: true });

    await expect(service.configure({ mode: "off", privateOrigin: null })).resolves.toMatchObject({
      mode: "off",
      phase: "off",
    });
    expect(fixture.events).toEqual([
      "host:disable:off:1",
      "teardown:attempt:1",
      "host:disable:off:2",
      "teardown:attempt:2",
    ]);
  });

  it("keeps Host route and connector credentials independently fenced through Private -> Off -> Connect", async () => {
    const fixture = remoteAccessFixture();
    await fixture.host.configureConnectPrivate("https://home.tailnet.test");
    fixture.events.splice(0);

    await expect(
      fixture.service.configure({ mode: "off", privateOrigin: null }),
    ).resolves.toMatchObject({ generation: 2, mode: "off" });
    await expect(
      fixture.service.configure({ mode: "connect", privateOrigin: null }),
    ).resolves.toMatchObject({ generation: 3, mode: "connect", phase: "ready" });

    expect(fixture.events).toEqual([
      "host:disable:private:2",
      "connect:enable:57",
      "host:connect:3",
    ]);
    expect(fixture.host.routeHistory).toEqual([
      { generation: 1, kind: "private" },
      { generation: 3, kind: "connect" },
    ]);
    expect(fixture.connect.credentialHistory).toEqual([{ action: "enable", generation: 57 }]);
    expect(fixture.host.generation).toBe(3);
    expect(fixture.connect.credentialGeneration).toBe(57);
  });

  it("revokes each active route before switching Connect -> Private -> Connect without equating generations", async () => {
    const fixture = remoteAccessFixture();

    await fixture.service.configure({ mode: "connect", privateOrigin: null });
    await fixture.service.configure({
      mode: "private",
      privateOrigin: "https://home.tailnet.test",
    });
    await fixture.service.configure({ mode: "connect", privateOrigin: null });

    expect(fixture.events).toEqual([
      "connect:enable:57",
      "host:connect:1",
      "host:disable:connect:2",
      "connect:disable:74",
      "host:private:3",
      "host:disable:private:4",
      "connect:enable:91",
      "host:connect:5",
    ]);
    expect(fixture.host.routeHistory).toEqual([
      { generation: 1, kind: "connect" },
      { generation: 3, kind: "private" },
      { generation: 5, kind: "connect" },
    ]);
    expect(fixture.connect.credentialHistory).toEqual([
      { action: "enable", generation: 57 },
      { action: "disable", generation: 74 },
      { action: "enable", generation: 91 },
    ]);
    expect(fixture.service.status).toMatchObject({
      generation: 5,
      mode: "connect",
      phase: "ready",
      routeOrigin: "https://home.connect.test",
    });
    expect(fixture.host.generation).not.toBe(fixture.connect.credentialGeneration);
  });

  it("rejects Connect queued during unlink and leaves no Connect resource after unlink completes", async () => {
    const mutations = new DesktopPersonalAccountMutationCoordinator();
    const fixture = remoteAccessFixture(mutations);
    let releaseUnlink!: () => void;
    const unlinkPaused = new Promise<void>((resolve) => {
      releaseUnlink = resolve;
    });
    let unlinkStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      unlinkStarted = resolve;
    });
    const unlink = mutations.run("unlink", async () => {
      unlinkStarted();
      await unlinkPaused;
      await fixture.connect.revokeResourceForUnlink();
    });
    await started;

    await expect(
      fixture.service.configure({ mode: "connect", privateOrigin: null }),
    ).rejects.toMatchObject({ code: "personal-account-unlink-in-progress" });
    expect(fixture.connect.credentialHistory).toEqual([]);

    releaseUnlink();
    await unlink;
    expect(fixture.connect.credentialHistory).toEqual([]);
  });

  it("keeps Host-owned teardown available when Account Connect management is unavailable", async () => {
    const fixture = remoteAccessFixture();
    const operationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
    const revoked: string[] = [];
    const service = new DesktopPersonalRemoteAccessService({
      connectFactory: () => ({
        management: null,
        teardown: {
          revokeResourceForUnlink: async (input: string) => void revoked.push(input),
        } as never,
      }),
      connectUnavailableDetail: "Opensteer Connect is disabled in this source build.",
      host: fixture.host,

      runtime: { current: async () => fixture.runtime },
    });

    await expect(service.revokeConnectResourceForUnlink(operationId)).resolves.toBeUndefined();
    expect(revoked).toEqual([operationId]);
    await expect(service.configure({ mode: "connect", privateOrigin: null })).rejects.toThrow(
      "disabled in this source build",
    );
  });

  it.each([
    { result: "disabled" as const, expectedMode: "off" as const },
    { result: "enabled" as const, expectedMode: "connect" as const },
  ])(
    "reconciles durable Connect $result intent while the Host is Off",
    async ({ expectedMode, result }) => {
      const fixture = remoteAccessFixture();
      const calls: string[] = [];
      fixture.host.accountLinked = true;
      const service = initializationService(fixture, {
        management: {
          reconcile: async () => {
            calls.push(`management:${result}`);
            if (result === "enabled") fixture.host.commitConnect();
            return { detail: null, state: result };
          },
        } as never,
        teardown: teardownSpy(calls),
      });

      await expect(service.initialize()).resolves.toMatchObject({ mode: expectedMode });
      expect(calls).toEqual([`management:${result}`]);
    },
  );

  it("cleans stale Connect intent on startup without overwriting a Private route", async () => {
    const fixture = remoteAccessFixture();
    const calls: string[] = [];
    await fixture.host.configureConnectPrivate("https://home.tailnet.test");
    const service = initializationService(fixture, {
      management: { reconcile: async () => void calls.push("management") } as never,
      teardown: teardownSpy(calls),
    });

    await expect(service.initialize()).resolves.toMatchObject({
      mode: "private",
      routeOrigin: "https://home.tailnet.test",
    });
    expect(calls).toEqual(["teardown:if-present"]);
  });

  it("brings up the route of an Opensteer that arrived with Remote access on", async () => {
    const fixture = remoteAccessFixture();
    // The Home moved to this Mac: its route is committed, and the Mac holds no credential for it.
    fixture.host.commitConnect();
    fixture.events.splice(0);
    const calls: string[] = [];
    const service = initializationService(fixture, {
      management: {
        enable: async () => {
          calls.push("enable");
          return { generation: 1, state: "enabled" };
        },
        isHealthy: true,
        reconcile: async () => {
          calls.push("reconcile");
          return { generation: null, state: "disabled" };
        },
      } as never,
      teardown: teardownSpy(calls),
    });

    await expect(service.initialize()).resolves.toMatchObject({
      mode: "connect",
      phase: "ready",
    });
    expect(calls).toEqual(["reconcile", "enable"]);
    expect(fixture.events).toEqual([]);
  });

  it("leaves Remote access off when the Home has it off", async () => {
    const fixture = remoteAccessFixture();
    const calls: string[] = [];
    const service = initializationService(fixture, {
      management: {
        enable: async () => void calls.push("enable"),
        reconcile: async () => ({ generation: null, state: "disabled" }),
      } as never,
      teardown: teardownSpy(calls),
    });

    await expect(service.initialize()).resolves.toMatchObject({ mode: "off" });
    expect(calls).toEqual([]);
    expect(fixture.events).toEqual([]);
  });

  it("never resurrects Connect in a build without Account management", async () => {
    const fixture = remoteAccessFixture();
    const calls: string[] = [];
    fixture.host.accountLinked = true;
    fixture.host.commitConnect();
    fixture.events.splice(0);
    const service = initializationService(fixture, {
      management: null,
      teardown: teardownSpy(calls),
    });

    await expect(service.initialize()).resolves.toMatchObject({ mode: "off" });
    expect(fixture.events).toEqual(["host:disable:connect:2"]);
    expect(calls).toEqual(["teardown:disable"]);
  });

  it("quiesces an in-flight management reconciliation before unlink checks the Host route", async () => {
    const fixture = remoteAccessFixture();
    const calls: string[] = [];
    fixture.host.accountLinked = true;
    const service = initializationService(fixture, {
      management: {
        quiesce: async () => {
          calls.push("management:quiesce");
          // Represents an earlier queued reconciliation committing Connect
          // before the serialized quiesce boundary gets ownership.
          fixture.host.commitConnect();
        },
      } as never,
      teardown: teardownSpy(calls),
    });

    await expect(service.disableConnectForUnlink()).resolves.toMatchObject({ mode: "off" });
    expect(calls).toEqual(["management:quiesce"]);
    expect(fixture.events.slice(-2)).toEqual(["host:connect:1", "host:disable:connect:2"]);
  });
});

/** Real orchestrators and connector supervisors on a fake clock, wired as the app wires them. */
describe("the connector of this Mac's Home", () => {
  afterEach(() => vi.useRealTimers());

  it("is kept, and is the only one to report, when the Home restarts", async () => {
    const mac = await connectedMac();
    mac.reports.splice(0);
    await mac.homeReady({ ...mac.home, observedAt: new Date().toISOString() });
    expect(mac.connectors.processes).toHaveLength(1);
    // The Home forgot what it was told before it restarted, so it is told at once.
    expect(mac.reports).toEqual(["ready"]);

    mac.reports.splice(0);
    mac.connectors.processes[0]!.ready = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(new Set(mac.reports)).toEqual(new Set(["offline"]));
  });

  it("starts once more when the Home was away for longer than a check", async () => {
    const mac = await connectedMac();
    await mac.homeAway(8_000);
    expect(mac.connectors.running()).toHaveLength(0);
    await mac.homeReady({ ...mac.home, observedAt: new Date().toISOString() });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mac.connectors.running()).toHaveLength(1);
  });

  it("does not come back beside that of the Home that moved here again", async () => {
    const mac = await connectedMac();
    mac.setAside();
    await mac.homeAway(10 * 60_000);
    await mac.homeReady(anotherHome(mac.home));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mac.connectors.running()).toHaveLength(1);
    expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });
  });

  it("ends before that of another Home starts, also when the Mac wakes just then", async () => {
    const mac = await connectedMac();
    mac.setAside();
    const ready = mac.homeReady(anotherHome(mac.home));
    const woken = mac.service.resumeDesiredConnect();
    await Promise.all([ready, woken]);
    expect(mac.mostAtOnce()).toBe(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mac.mostAtOnce()).toBe(1);
    expect(mac.connectors.running()).toEqual([mac.connectors.processes[1]]);
  });

  it("is that of the Home this Mac has once the one before has stopped", async () => {
    const mac = await connectedMac();
    mac.connectors.processes[0]!.endsOn = "SIGKILL";
    mac.setAside();
    // One Home comes and is parked again while the connector before it is still stopping.
    const parked = expect(mac.homeReady(anotherHome(mac.home))).rejects.toThrow("does not match");
    await vi.advanceTimersByTimeAsync(1_000);
    mac.stored.current = null;
    const ready = mac.homeReady(anotherHome(mac.home));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await Promise.all([parked, ready]);
    expect(mac.connectors.running()).toEqual([mac.connectors.processes[1]]);
    expect(mac.mostAtOnce()).toBe(1);
    expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });
  });

  it("starts for no Home that this Mac had before", async () => {
    const fixture = remoteAccessFixture();
    const homes = [fixture.runtime, anotherHome(fixture.runtime)];
    const starts: Array<() => Promise<void>> = [];
    const quieted: number[] = [];
    let current = 0;
    const service = new DesktopPersonalRemoteAccessService({
      connectFactory: (_home, beforeStart) => {
        const made = starts.push(beforeStart) - 1;
        const management = {
          quiesce: async () => void quieted.push(made),
          reconcile: async () => ({ detail: null, state: "disabled" }),
        };
        return { management: management as never, teardown: teardownSpy([]) };
      },
      host: fixture.host,
      runtime: { current: async () => homes[current]! },
    });
    await service.initialize();
    current = 1;
    await service.initialize();

    await expect(starts[0]!()).rejects.toThrow("another one now");
    expect(quieted).toEqual([]);
    await starts[1]!();
    expect(quieted).toEqual([0]);
  });

  it.each(["by itself", "when the Mac wakes", "when the person tries again"])(
    "comes up %s, if the one before would not end at first",
    async (occasion) => {
      const mac = await connectedMac();
      const before = mac.connectors.processes[0]!;
      before.endsOn = null;
      mac.setAside();
      const failed = expect(mac.homeReady(anotherHome(mac.home))).rejects.toThrow("did not stop");
      await vi.advanceTimersByTimeAsync(20_000);
      await failed;
      expect(mac.connectors.processes).toEqual([before]);
      expect(mac.service.status).toMatchObject({ phase: "error", retryable: true });

      before.endsOn = "SIGKILL";
      const again =
        occasion === "when the Mac wakes"
          ? mac.service.resumeDesiredConnect()
          : occasion === "when the person tries again"
            ? mac.service.repair()
            : undefined;
      await vi.advanceTimersByTimeAsync(30_000);
      await again;
      expect(mac.connectors.running()).toEqual([mac.connectors.processes[1]]);
      expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });
    },
  );

  it.each([
    ["turns Remote access off", "that of the Home before"],
    ["turns Remote access off", "its own"],
    ["unlinks this Mac", "that of the Home before"],
    ["unlinks this Mac", "its own"],
  ])("stays off once the person %s, although %s would not end", async (action, whose) => {
    const mac = await connectedMac();
    const stuck = mac.connectors.processes[0]!;
    stuck.endsOn = null;
    const home = whose === "its own" ? mac.home : anotherHome(mac.home);
    if (whose !== "its own") {
      mac.setAside();
      const failed = expect(mac.homeReady(home)).rejects.toThrow("did not stop");
      await vi.advanceTimersByTimeAsync(30_000);
      await failed;
    }
    const off =
      action === "unlinks this Mac"
        ? mac.service
            .disableConnectForUnlink()
            .then(() =>
              mac.service.revokeConnectResourceForUnlink(
                ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
              ),
            )
        : mac.service.configure({ mode: "off", privateOrigin: null });
    await vi.advanceTimersByTimeAsync(60_000);
    await off;
    expect(mac.service.status).toMatchObject({ mode: "off", phase: "off" });
    expect(mac.revoked).toEqual([home.discovery.hostInstanceId]);
    expect(mac.connectors.running()).toEqual([stuck]);
    expect(mac.logged).toEqual(
      whose === "its own" ? ["desktop.personal.remote-access.stop-failed"] : [],
    );
    const offAgain = mac.service.configure({ mode: "off", privateOrigin: null });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(offAgain).resolves.toMatchObject({ mode: "off", phase: "off" });

    stuck.endsOn = "SIGKILL";
    const woken = mac.service.resumeDesiredConnect();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await expect(woken).resolves.toMatchObject({ mode: "off", phase: "off" });
    expect(mac.connectors.processes).toEqual([stuck]);
  });

  it.each([
    ["ended late", "SIGKILL"],
    ["would not end", null],
  ] as const)("stays on for a Home that came while the connector %s", async (_how, endsOn) => {
    const mac = await connectedMac();
    mac.connectors.processes[0]!.endsOn = endsOn;
    const off = mac.service
      .configure({ mode: "off", privateOrigin: null })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    mac.setAside();
    mac.becomes(anotherHome(mac.home));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mac.revoked).toEqual([]);
    expect(await mac.homeStatus()).toMatchObject({ mode: "connect" });
    expect(mac.stored.current).toBeNull();
    expect(String(await off)).toContain("changed");
  });

  it("stays on for a Home that came right after the route of the one before went off", async () => {
    const mac = await connectedMac();
    mac.whenOff.push(() => {
      mac.setAside();
      mac.becomes(anotherHome(mac.home));
    });
    await expect(mac.service.configure({ mode: "off", privateOrigin: null })).rejects.toThrow(
      "changed",
    );
    expect(mac.revoked).toEqual([]);
    expect(mac.stored.current).toBeNull();
  });

  it("is revoked as soon as the route is off, not after another wait for it to end", async () => {
    const mac = await connectedMac();
    mac.connectors.processes[0]!.endsOn = null;
    const off = mac.service
      .configure({ mode: "off", privateOrigin: null })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(21_000);
    // The Home stops: nothing may be left that only it could still do.
    await mac.homeAway(60_000);
    expect(mac.revoked).toEqual([mac.home.discovery.hostInstanceId]);
    expect(await off).toMatchObject({ mode: "off", phase: "off" });
  });

  it("is not revoked at another Home than the one that was meant", async () => {
    const meant = personalRuntime();
    const sent: unknown[] = [];
    const adapter = new DesktopPersonalHostRemoteAdapter({
      host: { revokeConnectResource: async (...request: unknown[]) => sent.push(request) } as never,
      runtime: { current: async () => anotherHome(meant) },
    });
    const operationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
    await expect(adapter.revokeConnectResource(operationId, meant)).rejects.toThrow("changed");
    expect(sent).toEqual([]);
  });

  it.each([
    ["private", "enabled", "provision"],
    ["off", "disabled", "revoke"],
    ["off", null, null],
  ] as const)(
    "is not waited for at the start of a Home that is %s, whatever is left of Connect (%s)",
    async (mode, desiredState, kind) => {
      const mac = await connectedMac();
      const before = mac.connectors.processes[0]!;
      before.endsOn = null;
      mac.setAside();
      const home = anotherHome(mac.home);
      const operationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
      if (desiredState)
        mac.stored.current = {
          authority: home,
          credential: null,
          desiredState,
          pendingOperation: { kind, operationId },
          schemaVersion: 2,
        };
      const ready = mac.homeReady(home, mode).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(mac.stored.current).toBeNull();
      expect(mac.revoked).toEqual(desiredState ? [home.discovery.hostInstanceId] : []);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await ready).toMatchObject({ mode, phase: mode === "off" ? "off" : "ready" });
      expect(mac.connectors.processes).toEqual([before]);
    },
  );

  it("is not replaced once the app quits", async () => {
    const mac = await connectedMac();
    mac.connectors.processes[0]!.endsOn = "SIGKILL";
    mac.setAside();
    const ready = expect(mac.homeReady(anotherHome(mac.home))).rejects.toThrow(
      "could not be reconciled",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const quit = mac.service.shutdown();
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all([ready, quit]);
    expect(mac.connectors.running()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mac.connectors.processes).toHaveLength(1);
  });
});

/** Opensteer moved back to this Mac: the same Deployment, made here as another Host. */
function anotherHome(home: PersonalHostRuntimeRecord): PersonalHostRuntimeRecord {
  const origin = "http://127.0.0.1:4320";
  return testPersonalHostRuntime({
    ...home,
    discovery: {
      ...home.discovery,
      canonicalOrigin: origin,
      hostInstanceId: createId("hostInstance"),
    },
    localOrigin: origin,
  });
}

/** A Mac whose Home has Remote access on, with its connector up. */
async function connectedMac() {
  const connectors = await testConnectors();
  vi.useFakeTimers();
  const home = personalRuntime();
  let current: PersonalHostRuntimeRecord | null = home;
  let host = new StatefulRemoteHost(home, []);
  host.commitConnect();
  const runtime = { current: async () => structuredClone(current) };
  const stored: { current: DesktopConnectCredentialState | null } = { current: null };
  const store = {
    clear: async () => void (stored.current = null),
    load: async () => structuredClone(stored.current),
    save: async (_deploymentId: unknown, state: DesktopConnectCredentialState) =>
      structuredClone((stored.current = state)),
  };
  const reports: string[] = [];
  const projection = {
    publish: async ({ state }: PersonalHostConnectProjection) => void reports.push(state),
  };
  const logged: string[] = [];
  /** What happens right after a route went off. */
  const whenOff: Array<() => void> = [];
  /** The Homes that were asked to end their tunnel. */
  const revoked: string[] = [];
  let most = 0;
  const service: DesktopPersonalRemoteAccessService = new DesktopPersonalRemoteAccessService({
    connectFactory: (home, beforeStart) => {
      let management: PersonalHostConnectOrchestrator | null = null;
      const supervisor = connectors.supervisor({
        onStatus: (status) => {
          most = Math.max(most, connectors.running().length);
          management?.onConnectorStatus(status);
        },
        runtime,
      });
      const { deploymentId } = home.discovery;
      const teardown = new PersonalHostConnectTeardownCoordinator({
        deploymentId,
        projection,
        revocation: new DesktopPersonalHostRemoteAdapter({
          host: {
            revokeConnectResource: async (_home: unknown, request: RevokeConnectRequest) =>
              revoked.push(request.hostInstanceId),
          } as never,
          runtime,
        }),
        runtime,
        store,
        supervisor,
      });
      management = new PersonalHostConnectOrchestrator({
        beforeStart,
        controlPlane: {
          provision: async () => connectorCredential(home),
          rotate: async () => connectorCredential(home),
        },
        deploymentId,
        onConnectorReachChange: (healthy) => service.noteConnectorReach(healthy),
        projection,
        routes: {
          configureConnect: async () => (await host.status()).route,
          disableConnect: () => host.disableConnect(),
        },
        runtime,
        store,
        supervisor,
        teardown,
      });
      return { management, teardown };
    },
    host: {
      configureConnect: (origin) => host.configureConnect(origin),
      configureConnectPrivate: (origin) => host.configureConnectPrivate(origin),
      disableConnect: async () => {
        await host.disableConnect();
        for (const then of whenOff) then();
      },
      status: () => host.status(),
    },
    log: (event) => logged.push(event),
    runtime,
  });
  await service.initialize();
  expect(connectors.running()).toHaveLength(1);
  const becomes = (
    next: PersonalHostRuntimeRecord,
    mode: "connect" | "off" | "private" = "connect",
  ) => {
    current = next;
    host = new StatefulRemoteHost(next, []);
    if (mode === "private") void host.configureConnectPrivate("https://home.tailnet.test");
    else if (mode === "connect") host.commitConnect();
  };
  return {
    becomes,
    connectors,
    home,
    homeAway: async (milliseconds: number) => {
      current = null;
      await vi.advanceTimersByTimeAsync(milliseconds);
    },
    /** The app brings Remote access up each time this Mac's Home becomes ready. */
    homeReady: (next: PersonalHostRuntimeRecord, mode?: "off" | "private") => {
      becomes(next, mode);
      return service.initialize();
    },
    homeStatus: () => host.status(),
    logged,
    mostAtOnce: () => most,
    reports,
    revoked,
    service,
    /** Opensteer moved to another computer: its folder is renamed, the credential in it. */
    setAside: () => {
      const folder = path.join(
        connectors.dataDirectory,
        "deployments",
        home.discovery.deploymentId,
      );
      renameSync(folder, `${folder}.moved`);
      stored.current = null;
    },
    stored,
    whenOff,
  };
}

function connectorCredential(home: PersonalHostRuntimeRecord): ConnectCredentialResponse {
  return {
    canonicalOrigin: home.discovery.canonicalOrigin,
    connectorCredentialGeneration: 1,
    deploymentId: home.discovery.deploymentId,
    hostInstanceId: home.discovery.hostInstanceId,
    hostKeyFingerprint: hostKeyFingerprint(home.discoveryEnvelope.publicKey.spki),
    routeOrigin: "https://home.connect.test",
    tunnelToken: `eyJ${"x".repeat(80)}`,
  };
}

function initializationService(
  fixture: ReturnType<typeof remoteAccessFixture>,
  components: PersonalHostConnectComponents,
) {
  return new DesktopPersonalRemoteAccessService({
    connectFactory: () => components,
    host: fixture.host,

    runtime: { current: async () => fixture.runtime },
  });
}

function teardownSpy(calls: string[]) {
  return {
    disable: async () => void calls.push("teardown:disable"),
    reconcileIfPresent: async () => {
      calls.push("teardown:if-present");
      return true;
    },
    revokeResourceForUnlink: async () => undefined,
    stopConnector: async () => undefined,
  } as never;
}

function remoteAccessFixture(mutations?: DesktopPersonalAccountMutationCoordinator) {
  const events: string[] = [];
  const runtime = personalRuntime();
  const host = new StatefulRemoteHost(runtime, events);
  const connect = new IndependentConnectLifecycle(host, events);
  const service = new DesktopPersonalRemoteAccessService({
    connectFactory: () => ({
      management: connect as unknown as PersonalHostConnectOrchestrator,
      teardown: connect as never,
    }),
    host,

    ...(mutations ? { mutations } : {}),
    runtime: { current: async () => runtime },
  });
  return { connect, events, host, runtime, service };
}

class StatefulRemoteHost {
  accountLinked = true;
  generation = 0;
  readonly routeHistory: Array<{
    readonly generation: number;
    readonly kind: "connect" | "private";
  }> = [];
  readonly #authority: PersonalHostRuntimeRecord;
  readonly #events: string[];
  #mode: "connect" | "off" | "private" = "off";
  #route: PersonalHostAccessRouteEnvelope | null = null;

  constructor(authority: PersonalHostRuntimeRecord, events: string[]) {
    this.#authority = authority;
    this.#events = events;
  }

  async status(): Promise<PersonalRemoteAccessStatus> {
    return this.#status();
  }

  async disableConnect(): Promise<void> {
    const previous = this.#mode;
    this.generation += 1;
    this.#events.push(`host:disable:${previous}:${this.generation}`);
    this.#mode = "off";
    this.#route = null;
  }

  async configureConnectPrivate(origin: string): Promise<PersonalRemoteAccessStatus> {
    this.generation += 1;
    this.#events.push(`host:private:${this.generation}`);
    this.#mode = "private";
    this.#route = routeEnvelope(this.#authority, "private", this.generation, origin);
    this.routeHistory.push({ generation: this.generation, kind: "private" });
    return this.#status();
  }

  async configureConnect(origin: string): Promise<PersonalHostAccessRouteEnvelope> {
    this.#commitConnect(origin);
    return this.#route!;
  }

  commitConnect(): void {
    this.#commitConnect("https://home.connect.test");
  }

  #commitConnect(origin: string): void {
    this.generation += 1;
    this.#events.push(`host:connect:${this.generation}`);
    this.#mode = "connect";
    this.#route = routeEnvelope(this.#authority, "connect", this.generation, origin);
    this.routeHistory.push({ generation: this.generation, kind: "connect" });
  }

  #status(): PersonalRemoteAccessStatus {
    return PersonalRemoteAccessStatusSchema.parse({
      accountLink: this.accountLinked
        ? {
            generation: "g".repeat(43),
            issuer: "https://account.opensteer.test",
            state: "active",
            subject: "acct_00000000-0000-4000-8000-000000000000",
          }
        : null,
      generation: this.generation,
      mode: this.#mode,
      route: this.#route,
      schemaVersion: 2,
    });
  }
}

class IndependentConnectLifecycle {
  credentialGeneration = 40;
  readonly credentialHistory: Array<{
    readonly action: "disable" | "enable";
    readonly generation: number;
  }> = [];
  readonly #events: string[];
  readonly #host: StatefulRemoteHost;

  constructor(host: StatefulRemoteHost, events: string[]) {
    this.#host = host;
    this.#events = events;
  }

  async enable(): Promise<never> {
    this.credentialGeneration += 17;
    this.credentialHistory.push({ action: "enable", generation: this.credentialGeneration });
    this.#events.push(`connect:enable:${this.credentialGeneration}`);
    this.#host.commitConnect();
    return { generation: this.credentialGeneration, state: "enabled" } as never;
  }

  async disable(): Promise<never> {
    this.credentialGeneration += 17;
    this.credentialHistory.push({ action: "disable", generation: this.credentialGeneration });
    this.#events.push(`connect:disable:${this.credentialGeneration}`);
    return { generation: null, state: "disabled" } as never;
  }

  async reconcile(): Promise<never> {
    return { generation: this.credentialGeneration, state: "enabled" } as never;
  }

  async quiesce(): Promise<void> {}

  async reconcileIfPresent(): Promise<boolean> {
    return false;
  }

  async revokeResourceForUnlink(): Promise<void> {
    this.credentialHistory.splice(0);
  }

  async shutdown(): Promise<void> {}
}

function personalRuntime(): PersonalHostRuntimeRecord {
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
    observedAt: "2026-08-12T12:00:00.000Z",
    ownership: "desktop-personal-host-supervisor",
    schemaVersion: 1,
    state: "ready",
    verification: "signed-loopback-discovery",
  });
}

function routeEnvelope(
  runtime: PersonalHostRuntimeRecord,
  kind: "connect" | "private",
  generation: number,
  origin: string,
): PersonalHostAccessRouteEnvelope {
  return PersonalHostAccessRouteEnvelopeSchema.parse({
    document: {
      authority: runtime.discovery,
      documentVersion: 2,
      purpose: "opensteer-personal-access-route",
      route: { generation, kind, origin },
    },
    publicKey: { algorithm: "Ed25519", spki: "A".repeat(59) },
    schemaVersion: 1,
    signature: "A".repeat(86),
  });
}
