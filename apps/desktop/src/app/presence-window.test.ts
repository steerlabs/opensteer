import { EventEmitter } from "node:events";
import { archiveDownloadPresenceAction, createId } from "@opensteer/core";
import type { DeploymentAccessSnapshot } from "@opensteer/protocol/desktop";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PresenceWindow,
  presenceWindowDevice,
  presenceWindowIdleMs,
  presenceWindowLongestMs,
  shutPresenceWindowOn,
} from "./presence-window.js";

const phone = createId("device");
const helper = createId("runner");
const command = (type: string, input: Readonly<Record<string, unknown>>) => ({
  type,
  input: { type, idempotencyKey: "k", ...input },
});
const scope = { deploymentId: "dep_1", sessionId: "ses_1", device: `device:${phone}` };
const touchId = () => Promise.resolve("confirmed" as const);

describe("the one device a Touch ID may go on covering", () => {
  it("is the device a change to one device names", () => {
    const device = `device:${phone}`;
    expect(
      presenceWindowDevice(
        command("access.set", { change: { kind: "screen", deviceId: phone, rule: "allow" } }),
      ),
    ).toBe(device);
    expect(
      presenceWindowDevice(
        command("machine.access.update", {
          deviceId: phone,
          expectedRevision: 3,
          policy: { use: true, reach: "owner", commands: false, forwarding: false, shares: [] },
        }),
      ),
    ).toBe(device);
    expect(
      presenceWindowDevice(
        command("integration.computer.setup.set", {
          input: {
            kind: "app",
            access: "read-write",
            app: null,
            definitionId: "android-phone",
            deviceId: phone,
          },
        }),
      ),
    ).toBe(device);
    expect(
      presenceWindowDevice(
        command("runner.enrollment.createPhone", {
          name: "Pixel 8",
          screen: { target: { kind: "phone", deviceId: phone }, access: "read-write" },
        }),
      ),
    ).toBe(device);
    expect(
      presenceWindowDevice(
        command("phone.screen.attach", {
          runnerId: helper,
          target: { kind: "phone", deviceId: phone },
          access: "read-write",
        }),
      ),
    ).toBe(device);
    expect(
      presenceWindowDevice(
        command("iphone.screen.attach", {
          driverRunnerId: helper,
          target: { kind: "phone", deviceId: phone },
          screen: { access: "read-write" },
        }),
      ),
    ).toBe(device);
  });

  it("keeps a device named by its Runner apart from any device named by its own id", () => {
    expect(
      presenceWindowDevice(
        command("integration.computer.setup.set", {
          input: {
            kind: "app",
            access: "read",
            app: null,
            definitionId: "android-phone",
            runnerId: helper,
          },
        }),
      ),
    ).toBe(`runner:${helper}`);
  });

  it("is nothing for a new device, an answer to an agent, or a change past one device", () => {
    const never = [
      // Removing, signing out, moving, connecting agents, plugins, chats, downloading everything.
      command("machine.revoke", { machineId: phone }),
      command("session.revoke", { sessionId: createId("authSession") }),
      command("mainComputer.change.start", { target: { kind: "device", deviceId: phone } }),
      command("connection.token.create", {}),
      command("connection.authorize", {}),
      command("connection.update", {}),
      command("plugins.access.set", {}),
      command("channel.chat.create", {}),
      { type: archiveDownloadPresenceAction, input: {} },
      // Answers to an agent: a Request, and a review of its ask.
      command("request.respond", {
        requestId: createId("request"),
        response: { kind: "choice", optionId: "allow" },
      }),
      command("machine.access.update", {
        deviceId: phone,
        expectedRevision: 3,
        policy: { reach: "owner", commands: false, forwarding: false, shares: [] },
        requestReview: { requestId: createId("request"), revision: "4" },
      }),
      // A device that does not exist yet.
      command("runner.enrollment.createPhone", { name: "Pixel 8" }),
      command("runner.enrollment.createPhone", {
        name: "Pixel 8",
        screen: { target: { kind: "new" }, access: "read-write" },
      }),
      command("phone.screen.attach", { runnerId: helper, target: { kind: "new" }, access: null }),
      command("runner.enrollment.createLocal", { name: "MacBook", allowedModules: ["shell"] }),
      // A plugin's access is not one device's.
      command("access.set", {
        change: {
          kind: "plugin",
          pluginId: "plg_1",
          source: { kind: "device", deviceId: phone },
          rule: "allow",
        },
      }),
      // Not a command the Home would run as written.
      command("access.set", { change: { kind: "screen", deviceId: phone, rule: "allow" }, x: 1 }),
    ];
    for (const subject of never) expect(presenceWindowDevice(subject), subject.type).toBeNull();
    // The person approving an agent's proposal of a change it would otherwise cover.
    expect(
      presenceWindowDevice({
        ...command("access.set", { change: { kind: "screen", deviceId: phone, rule: "allow" } }),
        approving: true,
      }),
    ).toBeNull();
  });
});

describe("a Touch ID covering the next changes to the same device", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens only on a Touch ID, and covers only its own device, Opensteer and session", async () => {
    const window = new PresenceWindow();
    expect(window.covers(scope)).toBe(false);
    for (const answer of ["cancelled", "unavailable", "signed-in-again"] as const)
      await window.confirm(scope, () => Promise.resolve(answer));
    expect(window.covers(scope)).toBe(false);
    expect(await window.confirm(scope, touchId)).toBe("confirmed");
    expect(window.covers(scope)).toBe(true);
    expect(window.covers({ ...scope, device: `device:${createId("device")}` })).toBe(false);
    expect(window.covers({ ...scope, deploymentId: "dep_2" })).toBe(false);
    expect(window.covers({ ...scope, sessionId: "ses_2" })).toBe(false);
    expect(window.covers(scope)).toBe(true);
  });

  it("moves to the device the last Touch ID was for", async () => {
    const window = new PresenceWindow();
    const other = { ...scope, device: `device:${createId("device")}` };
    await window.confirm(scope, touchId);
    await window.confirm(other, touchId);
    expect(window.covers(other)).toBe(true);
    expect(window.covers(scope)).toBe(false);
  });

  it("lapses three minutes after the last change it covered", async () => {
    const window = new PresenceWindow();
    await window.confirm(scope, touchId);
    vi.advanceTimersByTime(presenceWindowIdleMs - 1);
    expect(window.covers(scope)).toBe(true);
    vi.advanceTimersByTime(presenceWindowIdleMs - 1);
    expect(window.covers(scope)).toBe(true);
    vi.advanceTimersByTime(presenceWindowIdleMs);
    expect(window.covers(scope)).toBe(false);
  });

  it("lapses ten minutes after the Touch ID, however often it is used", async () => {
    const window = new PresenceWindow();
    await window.confirm(scope, touchId);
    for (let elapsed = 0; elapsed + 60_000 < presenceWindowLongestMs; elapsed += 60_000) {
      vi.advanceTimersByTime(60_000);
      expect(window.covers(scope)).toBe(true);
    }
    vi.advanceTimersByTime(60_000);
    expect(window.covers(scope)).toBe(false);
  });

  it("reads a clock that went back as lapsed", async () => {
    const window = new PresenceWindow();
    await window.confirm(scope, touchId);
    vi.setSystemTime(Date.now() - 1);
    expect(window.covers(scope)).toBe(false);
  });

  it("stays shut when it was cleared while the Touch ID showed", async () => {
    const window = new PresenceWindow();
    let answer: (value: "confirmed") => void = () => undefined;
    const asked = window.confirm(
      scope,
      () => new Promise<"confirmed">((resolve) => (answer = resolve)),
    );
    window.clear();
    answer("confirmed");
    expect(await asked).toBe("confirmed");
    expect(window.covers(scope)).toBe(false);
  });
});

describe("shutting the window", () => {
  function signedInSnapshot(
    overrides: {
      readonly selectedDeploymentId?: string | null;
      readonly account?: Partial<DeploymentAccessSnapshot["account"]>;
      readonly status?: DeploymentAccessSnapshot["deployments"][number]["status"];
    } = {},
  ): DeploymentAccessSnapshot {
    const selectedDeploymentId =
      overrides.selectedDeploymentId === undefined ? "dep_1" : overrides.selectedDeploymentId;
    return {
      account: { available: true, status: "signed-in", subject: "usr_1", ...overrides.account },
      deployments: [{ id: "dep_1", status: overrides.status ?? "connected" }],
      selectedDeploymentId,
    } as unknown as DeploymentAccessSnapshot;
  }

  async function watched() {
    const window = new PresenceWindow();
    const power = new EventEmitter();
    const listeners = new Set<(snapshot: DeploymentAccessSnapshot) => void>();
    let current = signedInSnapshot();
    const access = {
      snapshot: () => current,
      subscribe: (listener: (next: DeploymentAccessSnapshot) => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const quit = new AbortController();
    shutPresenceWindowOn(window, { power, access, quit: quit.signal });
    const publish = (next: DeploymentAccessSnapshot) => {
      current = next;
      for (const listener of listeners) listener(next);
    };
    await window.confirm(scope, touchId);
    return { window, power, publish, quit, listeners };
  }

  it.each(["lock-screen", "suspend", "user-did-resign-active"])(
    "on %s: someone else may be at this Mac",
    async (event) => {
      const { window, power } = await watched();
      power.emit(event);
      expect(window.covers(scope)).toBe(false);
    },
  );

  it("when the app quits, and then stops listening", async () => {
    const { window, power, quit, listeners } = await watched();
    quit.abort();
    expect(window.covers(scope)).toBe(false);
    expect(listeners.size).toBe(0);
    for (const event of ["lock-screen", "suspend", "user-did-resign-active"])
      expect(power.listenerCount(event)).toBe(0);
  });

  it.each([
    ["the person signs out", signedInSnapshot({ account: { status: "signed-out" } })],
    ["another account signs in", signedInSnapshot({ account: { subject: "usr_2" } })],
    ["the person opens another Opensteer", signedInSnapshot({ selectedDeploymentId: "dep_2" })],
    ["this Opensteer needs a sign-in again", signedInSnapshot({ status: "needs-sign-in" })],
  ])("when %s", async (_when, next) => {
    const { window, publish } = await watched();
    publish(next);
    expect(window.covers(scope)).toBe(false);
  });

  it("not when nothing about who is signed in where changed", async () => {
    const { window, publish } = await watched();
    publish(signedInSnapshot({ status: "offline" }));
    publish(signedInSnapshot());
    expect(window.covers(scope)).toBe(true);
  });
});
