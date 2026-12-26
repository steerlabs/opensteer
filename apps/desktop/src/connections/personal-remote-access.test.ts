import { renameSync, rmSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { RemoteAccessHelperUnavailableError } from "../releases/cloudflared-release.js";
import { remoteAccessFailureDetail } from "./remote-administration-executor.js";
import { createId } from "@opensteer/core";
import {
  ConnectOperationIdSchema,
  PersonalHostAccessRouteEnvelopeSchema,
  type ConnectCredentialResponse,
  type PersonalHostAccessRouteEnvelope,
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
    await fixture.host.configureConnectPrivate(fixture.runtime, "https://studio.tail2f9.ts.net");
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
    await fixture.host.configureConnectPrivate(fixture.runtime, "https://home.tailnet.test");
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

    await expect(
      service.revokeConnectResourceForUnlink(fixture.runtime, operationId),
    ).resolves.toBeUndefined();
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
    await fixture.host.configureConnectPrivate(fixture.runtime, "https://home.tailnet.test");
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

  it("brings it up when asked again, where the Account had not yet confirmed the move", async () => {
    const fixture = remoteAccessFixture();
    fixture.host.commitConnect();
    const answer = fixture.host.status.bind(fixture.host);
    fixture.host.status = async () => {
      throw new Error("Personal Host answered HTTP 400.");
    };
    const service = initializationService(fixture, {
      management: {
        enable: async () => ({ generation: 1, state: "enabled" }),
        isHealthy: true,
        reconcile: async () => ({ generation: null, state: "disabled" }),
      } as never,
      teardown: teardownSpy([]),
    });
    await expect(service.initialize()).rejects.toThrow("HTTP 400");
    fixture.host.status = answer;
    await expect(service.initialize()).resolves.toMatchObject({ mode: "connect", phase: "ready" });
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

    await expect(service.disableConnectForUnlink(fixture.runtime)).resolves.toMatchObject({
      mode: "off",
    });
    expect(calls).toEqual(["management:quiesce"]);
    expect(fixture.events.slice(-2)).toEqual(["host:connect:1", "host:disable:connect:2"]);
  });
});

/** Real orchestrators and connector supervisors on a fake clock, wired as the app wires them. */
describe("the connector of this Mac's Home", () => {
  afterEach(() => vi.useRealTimers());

  it("is kept, and is the only one to report, when the Home restarts", async () => {
    const mac = await connectedMac();
    await mac.homeReady({ ...mac.home, observedAt: new Date().toISOString() });
    expect(mac.connectors.processes).toHaveLength(1);

    mac.reports.splice(0);
    mac.connectors.processes[0]!.ready = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(new Set(mac.reports)).toEqual(new Set(["offline"]));
  });

  it.each([
    [1, "shorter", 2_000],
    [3, "shorter", 2_000],
    [1, "longer", 20_000],
    [3, "longer", 20_000],
  ])("is one after %i restarts, each %s than a check", async (restarts, _than, away) => {
    const mac = await connectedMac();
    for (let restart = 0; restart < restarts; restart += 1) {
      await mac.homeAway(away);
      await mac.homeReady({ ...mac.home, observedAt: new Date().toISOString() });
      await vi.advanceTimersByTimeAsync(2 * 60_000);
    }
    mac.reporters.splice(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mac.connectors.running()).toHaveLength(1);
    expect(new Set(mac.reporters).size).toBe(1);
  });

  it("starts at once for another Home while the one before would not end", async () => {
    const mac = await connectedMac();
    const [before] = mac.connectors.processes;
    before!.endsOn = null;
    mac.setAside();
    mac.reporters.splice(0);
    await mac.homeReady(anotherHome(mac.home));
    expect(mac.connectors.running()).toEqual([before, mac.connectors.processes[1]]);
    expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });

    // The one before is asked to end, and says and starts nothing more.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mac.logged).toEqual(["desktop.personal.remote-access.stop-failed"]);
    expect(mac.connectors.processes).toHaveLength(2);
    expect(new Set(mac.reporters)).toEqual(new Set([1]));
  });

  it("starts anew for a Home that restarted if its own was rejected and not cleaned up", async () => {
    const mac = await connectedMac();
    // Its token cannot be removed without the folder it is in.
    rmSync(mac.connectFolder, { recursive: true });
    mac.connectors.processes[0]!.stderr.write("ERR Unauthorized: Tunnel not found\n");
    await vi.advanceTimersByTimeAsync(1_000);
    await mac.homeReady({ ...mac.home, observedAt: new Date().toISOString() });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mac.connectors.running()).toEqual([mac.connectors.processes[1]]);
    expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });
  });

  it("starts at once for a Home that restarted if its own would not end meanwhile", async () => {
    const mac = await connectedMac();
    const [before] = mac.connectors.processes;
    before!.endsOn = null;
    await mac.homeAway(8_000);
    await mac.homeReady({ ...mac.home, observedAt: new Date().toISOString() });
    expect(mac.connectors.running()).toEqual([before, mac.connectors.processes[1]]);
    expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });
  });

  it("stays the one it is, and up, when it is asked for again", async () => {
    const mac = await connectedMac();
    const [running] = mac.connectors.processes;
    const reach: string[] = [];
    mac.service.subscribe(({ mode, phase }) => reach.push(`${mode} ${phase}`));
    // As the Home is ready, and again as the Account confirms the move: once the first has worked,
    // and while it still runs.
    await mac.service.initialize();
    const seen = mac.holdHomeStatus();
    const twice = [mac.service.initialize(), mac.service.initialize()];
    seen();
    await Promise.all(twice);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mac.connectors.processes).toEqual([running]);
    expect(mac.connectors.running()).toEqual([running]);
    expect(mac.accountAsked()).toBe(1);
    expect(new Set(reach)).toEqual(new Set(["connect provisioning", "connect ready"]));
    expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });
  });

  it("can be turned on and off for a new Home while the one before would not end", async () => {
    const mac = await connectedMac();
    const [before] = mac.connectors.processes;
    before!.endsOn = null;
    mac.setAside();
    await expect(mac.homeReady(anotherHome(mac.home), "off")).resolves.toMatchObject({
      phase: "off",
    });
    await expect(
      mac.service.configure({ mode: "connect", privateOrigin: null }),
    ).resolves.toMatchObject({ mode: "connect", phase: "ready" });
    expect(mac.connectors.running()).toEqual([before, mac.connectors.processes[1]]);

    await expect(
      mac.service.configure({ mode: "off", privateOrigin: null }),
    ).resolves.toMatchObject({ mode: "off", phase: "off" });
    expect(mac.connectors.running()).toEqual([before]);
  });

  // Failure mode: Off waits for the connector to end. The Home that came meanwhile was turned off.
  it("leaves another Home on that came while it was being turned off", async () => {
    const mac = await connectedMac();
    mac.connectors.processes[0]!.endsOn = "SIGKILL";
    const off = mac.service.configure({ mode: "off", privateOrigin: null });
    const refused = expect(off).rejects.toThrow("couldn't get an answer");
    // It waits for the connector to end.
    await vi.advanceTimersByTimeAsync(1_000);
    const ready = mac.homeReady(anotherHome(mac.home, createId("deployment")));
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([refused, ready]);
    expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });
  });

  // Failure mode: a sign-out taken up again went on with whichever Home ran by then.
  it("is not touched by the sign-out of the Home it took over from", async () => {
    const mac = await connectedMac();
    mac.setAside();
    await mac.homeReady(anotherHome(mac.home));
    const operationId = ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`);
    await expect(mac.service.disableConnectForUnlink(mac.home)).rejects.toThrow(/changed/u);
    await expect(mac.service.revokeConnectResourceForUnlink(mac.home, operationId)).rejects.toThrow(
      /changed/u,
    );
    await expect(mac.service.initialize()).resolves.toMatchObject({
      mode: "connect",
      phase: "ready",
    });
    expect(mac.connectors.running()).toEqual([mac.connectors.processes[1]]);
  });

  // Failure mode: the late answer to the old Off removed what turning on again had stored.
  it("keeps what was stored since an earlier Off, whenever that one is answered", async () => {
    const mac = await connectedMac();
    mac.nextRevocation(Promise.reject(new Error("The Account did not answer.")));
    await expect(mac.service.configure({ mode: "off", privateOrigin: null })).rejects.toThrow();
    mac.nextRevocation(Promise.reject(new Error("The Account did not answer.")));
    await expect(mac.service.initialize()).rejects.toThrow();
    const late = Promise.withResolvers<void>();
    mac.nextRevocation(late.promise);
    await vi.advanceTimersByTimeAsync(10_000);

    await mac.homeReady({ ...mac.home, observedAt: new Date().toISOString() }, "off");
    await mac.service.configure({ mode: "connect", privateOrigin: null });
    const stored = mac.stored();
    expect(stored).toMatchObject({ desiredState: "enabled", pendingOperation: null });
    late.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mac.stored()).toEqual(stored);
  });

  it("never comes back once another took its place, not on wake, repair or quit", async () => {
    const mac = await connectedMac();
    mac.setAside();
    mac.reporters.splice(0);
    const ready = mac.homeReady(anotherHome(mac.home));
    await Promise.all([ready, mac.service.resumeDesiredConnect()]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await mac.service.resumeDesiredConnect();
    await mac.service.repair();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mac.connectors.running()).toEqual([mac.connectors.processes[1]]);
    expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });

    await mac.service.shutdown();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mac.connectors.processes).toHaveLength(2);
    expect(mac.connectors.running()).toHaveLength(0);
    expect(new Set(mac.reporters)).toEqual(new Set([1]));
  });

  it.each(["off", "private"] as const)(
    "is not what a wake speaks to once a Home that is %s took over",
    async (mode) => {
      const mac = await connectedMac();
      const other = anotherHome(mac.home, createId("deployment"));
      const ready = mac.homeReady(other, mode);
      // It comes to its turn when the one before has long ended.
      const turns = [mac.service.initialize(), mac.service.initialize()];
      const woken = mac.service.resumeDesiredConnect();
      await Promise.all([ready, ...turns, woken]);
      expect(mac.service.status).toMatchObject({ mode, phase: mode === "off" ? "off" : "ready" });
    },
  );

  describe("was replaced while the Account still answers its repair", () => {
    /** The late answer is a credential from before whatever is done in the meantime. */
    async function replacedDuringRepair() {
      const mac = await connectedMac();
      const [before] = mac.connectors.processes;
      before!.endsOn = "SIGKILL";
      // The Home restarts, and its connector is rejected before this Mac has looked at it again.
      const seen = mac.holdHomeStatus();
      const ready = mac.homeReady({ ...mac.home, observedAt: new Date().toISOString() });
      const answer = mac.holdAccountAnswer();
      before!.stderr.write("ERR Unauthorized: Tunnel not found\n");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mac.accountAsked()).toBe(2);
      seen();
      await ready;
      expect(mac.accountAsked()).toBe(3);
      expect(mac.service.status).toMatchObject({ mode: "connect", phase: "ready" });
      return {
        ...mac,
        lateAnswer: async () => {
          answer();
          await vi.advanceTimersByTimeAsync(60_000);
        },
      };
    }

    it("keeps the credential of a rotation since then", async () => {
      const mac = await replacedDuringRepair();
      await mac.service.rotate(ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`));
      const rotated = mac.stored();
      expect(rotated?.credential?.connectorCredentialGeneration).toBe(2);
      await mac.lateAnswer();
      expect(mac.stored()).toEqual(rotated);
      await expect(mac.service.resumeDesiredConnect()).resolves.toMatchObject({ phase: "ready" });
      expect(mac.connectors.running()).toHaveLength(1);
    });

    it("stays off after it was turned off since then", async () => {
      const mac = await replacedDuringRepair();
      await mac.service.configure({ mode: "off", privateOrigin: null });
      await mac.lateAnswer();
      expect(mac.stored()).toBeUndefined();
      await expect(mac.service.initialize()).resolves.toMatchObject({ mode: "off", phase: "off" });
      expect(mac.connectors.running()).toHaveLength(0);
    });
  });

  it("ends with the app, also one that was replaced and has not ended yet", async () => {
    const mac = await connectedMac();
    mac.connectors.processes[0]!.endsOn = "SIGKILL";
    mac.setAside();
    await mac.homeReady(anotherHome(mac.home));
    const limit = new AbortController();
    const gone = vi.fn();
    const quit = mac.service.shutdown(limit.signal).then(gone);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mac.connectors.running()).toHaveLength(1);
    expect(gone).not.toHaveBeenCalled();
    limit.abort();
    await quit;
    expect(mac.connectors.running()).toHaveLength(0);
  });
});

/** Opensteer moved back to this Mac: the same Deployment unless another is named, as another Host. */
function anotherHome(
  home: PersonalHostRuntimeRecord,
  deploymentId = home.discovery.deploymentId,
): PersonalHostRuntimeRecord {
  const canonicalOrigin = "http://127.0.0.1:4320";
  return testPersonalHostRuntime({
    ...home,
    discovery: {
      ...home.discovery,
      canonicalOrigin,
      deploymentId,
      hostInstanceId: createId("hostInstance"),
    },
    localOrigin: canonicalOrigin,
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
  /** The Home a call names. Only the one that runs answers. */
  const at = async (named: PersonalHostRuntimeRecord) => {
    if (named.discovery.hostInstanceId !== current?.discovery.hostInstanceId)
      throw new Error("Opensteer couldn't get an answer.");
    return host;
  };
  const runtime = { current: async () => structuredClone(current) };
  const stored = new Map<string, DesktopConnectCredentialState>();
  const store = {
    load: async (id: string) => structuredClone(stored.get(id) ?? null),
    replace: async <Next extends DesktopConnectCredentialState | null>(
      id: string,
      from: DesktopConnectCredentialState | null,
      next: Next,
    ): Promise<Next> => {
      const current = stored.get(id) ?? null;
      if (!isDeepStrictEqual(current, next)) {
        if (!isDeepStrictEqual(current, from)) throw new Error("It changed meanwhile.");
        if (next) stored.set(id, next);
        else stored.delete(id);
      }
      return structuredClone(next);
    },
  };
  /** The Account's tunnel credential, and what the next answer and status wait for. */
  let generation = 1;
  let asked = 0;
  let nextAnswer: Promise<void> | undefined;
  let nextStatus: Promise<void> | undefined;
  let nextRevocation: Promise<void> | undefined;
  const logged: string[] = [];
  const reports: string[] = [];
  /** Which connector set made each report, of the ones made so far. */
  const reporters: number[] = [];
  let made = 0;
  const service: DesktopPersonalRemoteAccessService = new DesktopPersonalRemoteAccessService({
    connectFactory: (madeFor) => {
      const set = made++;
      let management: PersonalHostConnectOrchestrator | null = null;
      const supervisor = connectors.supervisor({
        onStatus: (status) => management?.onConnectorStatus(status),
        runtime,
      });
      const projection = {
        publish: async ({ state }: PersonalHostConnectProjection) => {
          reports.push(state);
          reporters.push(set);
        },
      };
      const teardown = new PersonalHostConnectTeardownCoordinator({
        home: madeFor,
        projection,
        revocation: {
          revokeConnectResource: async () => {
            const answer = nextRevocation;
            nextRevocation = undefined;
            await answer;
          },
        },
        runtime,
        store,
        supervisor,
      });
      management = new PersonalHostConnectOrchestrator({
        controlPlane: {
          provision: async () => {
            asked += 1;
            const credential = connectorCredential(madeFor, generation);
            const held = nextAnswer;
            nextAnswer = undefined;
            await held;
            return credential;
          },
          rotate: async () => connectorCredential(madeFor, (generation += 1)),
        },
        home: madeFor,
        onConnectorReachChange: (healthy) => {
          reporters.push(set);
          service.noteConnectorReach(healthy);
        },
        projection,
        routes: {
          configureConnect: async (named, origin) =>
            (await (await at(named)).status()).route ?? (await at(named)).configureConnect(origin),
          disableConnect: async (named) => (await at(named)).disableConnect(),
        },
        runtime,
        store,
        supervisor,
        teardown,
      });
      return { management, teardown };
    },
    host: {
      configureConnectPrivate: async (named, origin) =>
        (await at(named)).configureConnectPrivate(named, origin),
      disableConnect: async (named) => (await at(named)).disableConnect(),
      status: async (named) => {
        const held = nextStatus;
        nextStatus = undefined;
        await held;
        return (await at(named)).status();
      },
    },
    log: (event) => logged.push(event),
    runtime,
  });
  await service.initialize();
  expect(connectors.running()).toHaveLength(1);
  const { deploymentId } = home.discovery;
  const folder = path.join(connectors.dataDirectory, "deployments", deploymentId);
  return {
    accountAsked: () => asked,
    connectFolder: path.join(folder, "runtime", "connect"),
    connectors,
    /** The Account decides its next answer at once; it arrives when the returned function is called. */
    holdAccountAnswer: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      nextAnswer = promise;
      return resolve;
    },
    /** What becomes of the next revocation, once it is known. */
    nextRevocation: (answer: Promise<void>) => void (nextRevocation = answer),
    holdHomeStatus: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      nextStatus = promise;
      return resolve;
    },
    home,
    homeAway: async (milliseconds: number) => {
      current = null;
      await vi.advanceTimersByTimeAsync(milliseconds);
    },
    /** The app brings Remote access up each time this Mac's Home becomes ready. */
    homeReady: (
      next: PersonalHostRuntimeRecord,
      mode: "connect" | "off" | "private" = "connect",
    ) => {
      current = next;
      host = new StatefulRemoteHost(next, []);
      if (mode === "connect") host.commitConnect();
      if (mode === "private") void host.configureConnectPrivate(next, "https://home.tailnet.test");
      return service.initialize();
    },
    logged,
    reporters,
    reports,
    service,
    /** Opensteer moved to another computer: its folder is renamed, the credential in it. */
    setAside: () => {
      renameSync(folder, `${folder}.moved`);
      stored.delete(deploymentId);
    },
    stored: () => stored.get(deploymentId),
  };
}

function connectorCredential(
  home: PersonalHostRuntimeRecord,
  connectorCredentialGeneration: number,
): ConnectCredentialResponse {
  return {
    canonicalOrigin: home.discovery.canonicalOrigin,
    connectorCredentialGeneration,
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

  async configureConnectPrivate(
    _home: PersonalHostRuntimeRecord,
    origin: string,
  ): Promise<PersonalRemoteAccessStatus> {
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
