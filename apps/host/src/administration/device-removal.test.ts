import { createId, type AuthSessionId } from "@opensteer/core";
import { RealtimeHub } from "@opensteer/orchestration";
import type { HostToClientMessage } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { SealedHome } from "../main-computer/sealed-home.js";
import { finishDeviceRemoval, signOutDeviceSession } from "./device-removal.js";

const deviceSignedOutWith = vi.hoisted(() => vi.fn());
vi.mock("@opensteer/database", () => ({ deviceSignedOutWith }));

const bumped = vi.hoisted(() => [] as string[]);
vi.mock("@opensteer/database/personal-mutation", () => ({
  commitPersonalMutation: async (
    _database: unknown,
    action: (tx: unknown, mutation: { bumpResource(kind: string): void }) => Promise<void>,
  ) => action({}, { bumpResource: (kind) => bumped.push(kind) }),
}));

function removal(failing?: "refreshDeviceDrivers", revokedRunnerIds = [createId("runner")]) {
  const ownerId = createId("user");
  const deviceId = createId("device");
  const threadId = createId("thread");
  const endedSessionId = createId("authSession");
  const hub = new RealtimeHub();
  const closeRemovedLogin = vi.fn();
  const login = (sessionId: AuthSessionId) => {
    const messages: HostToClientMessage[] = [];
    hub.registerConnection({
      userId: ownerId,
      sessionId,
      sync: {
        attached: true,
        wake: () => undefined,
        close: () => undefined,
        observedThreadIds: () => [threadId],
      },
      sink: {
        id: crypto.randomUUID(),
        send: async (message: HostToClientMessage) => {
          messages.push(message);
        },
        close: sessionId === endedSessionId ? closeRemovedLogin : () => undefined,
      },
    } as never);
    return messages;
  };
  const removedLogin = login(endedSessionId);
  const survivingLogin = login(createId("authSession"));
  const profilesRemoved = vi.fn(async () => undefined);
  const detachRunner = vi.fn();
  const revoke = vi.fn(async () => undefined);
  const dependencies = {
    computerApps: {
      forgetDevice: () => undefined,
      detachRunner,
      refreshDeviceDrivers: async () => {
        if (failing === "refreshDeviceDrivers") throw new Error("Driver refresh failed");
      },
    },
    shellControl: { endMachineSessions: async () => undefined },
    runners: { revoke },
    channels: { relay: { forget: () => undefined } },
    browser: { abandonSession: () => undefined, profilesRemoved },
    // As the runtime's identity does: each ended login's sockets close.
    authenticator: {
      identity: {
        announceSessionsEnded: (ids: readonly AuthSessionId[]) => {
          for (const id of ids) hub.closeSession(id);
        },
      },
    },
    realtime: hub,
    store: { database: {} },
  };
  const removed = {
    removedDeviceIds: [deviceId],
    detachedDeviceBindings: [],
    endedSessionIds: [endedSessionId],
    deletedBrowserProfiles: [{ id: createId("browserProfile"), ownerId }],
    cancelledRequestIds: [],
    closedBrowserSessions: [],
    revokedComputerConnectionIds: [],
    revokedRunnerIds,
    events: [],
    requestEvents: [],
  };
  return {
    deviceId,
    finish: (afterResponse?: (effect: () => void) => void) =>
      finishDeviceRemoval(dependencies as never, removed as never, afterResponse),
    profilesRemoved,
    detachRunner,
    revoke,
    notice: { type: "host.browser-usage-changed", threadIds: [threadId] },
    triggersNotice: { type: "host.triggers-changed" },
    closeRemovedLogin,
    removedLogin,
    survivingLogin,
  };
}

it("reports only devices removed by the request that stopped a switch", async () => {
  const device = removal();
  const removed = vi.fn();
  const home = new SealedHome({ read: async () => undefined, stopMove: async () => removed });
  home.fence(true);
  const command = {
    type: "machine.revoke",
    machineId: device.deviceId,
    idempotencyKey: "remove",
  } as const;
  await expect(
    home.run(command, async () => {
      throw new Error("refused");
    }),
  ).rejects.toThrow("refused");
  await home.run(
    { type: "connection.revoke", connectionId: createId("agentConnection"), idempotencyKey: "end" },
    async () => {},
  );
  await removal().finish();
  expect(removed).not.toHaveBeenCalled();
  await home.run(command, () => device.finish());
  expect(removed).toHaveBeenCalledExactlyOnceWith([device.deviceId]);
});

it.each(["immediate", "after response", "cleanup failure"])(
  "closes the removed login before reporting a switch notice (%s)",
  async (path) => {
    const device = removal(path === "cleanup failure" ? "refreshDeviceDrivers" : undefined);
    const notice = vi.fn();
    const home = new SealedHome({ read: async () => undefined, stopMove: async () => notice });
    home.fence(true);
    const effects: (() => void)[] = [];
    const finish = home.removingDevice(() =>
      device.finish(path === "after response" ? (effect) => effects.push(effect) : undefined),
    );
    if (path === "cleanup failure") await expect(finish).rejects.toThrow("Driver refresh failed");
    else await finish;
    if (path === "after response") {
      expect(notice).not.toHaveBeenCalled();
      expect(device.closeRemovedLogin).not.toHaveBeenCalled();
      for (const effect of effects) effect();
      await Promise.resolve();
    }
    expect(device.closeRemovedLogin).toHaveBeenCalledOnce();
    expect(device.closeRemovedLogin).toHaveBeenCalledBefore(notice);
    expect(notice).toHaveBeenCalledExactlyOnceWith([device.deviceId]);
  },
);

it("finishes signing out even when the switch notice fails", async () => {
  const device = removal();
  const notice = vi.fn(() => {
    throw new Error("Could not save the notice");
  });
  const home = new SealedHome({ read: async () => undefined, stopMove: async () => notice });
  home.fence(true);
  await home.removingDevice(() => device.finish());
  expect(notice).toHaveBeenCalledExactlyOnceWith([device.deviceId]);
  expect(device.revoke).toHaveBeenCalledOnce();
  expect(device.survivingLogin).toEqual([device.notice, device.triggersNotice]);
});

it("refreshes surviving logins' open browser usage after the removed logins' sockets close", async () => {
  bumped.length = 0;
  const device = removal();
  const effects: (() => void)[] = [];
  await device.finish((effect) => effects.push(effect));
  expect(device.profilesRemoved).toHaveBeenCalledOnce();
  expect(bumped).toContain("browser-placement");
  // Nothing reaches a socket until the response is sent.
  expect(device.survivingLogin).toEqual([]);
  for (const effect of effects) effect();
  expect(device.removedLogin).toEqual([]);
  expect(device.survivingLogin).toEqual([device.notice, device.triggersNotice]);
});

it("still ends the removed logins, refreshes browser usage and publishes trigger changes when a later cleanup step fails", async () => {
  bumped.length = 0;
  const device = removal("refreshDeviceDrivers");
  await expect(device.finish()).rejects.toThrow("Driver refresh failed");
  expect(device.profilesRemoved).not.toHaveBeenCalled();
  expect(bumped).toEqual([]);
  expect(device.removedLogin).toEqual([]);
  expect(device.survivingLogin).toEqual([device.notice, device.triggersNotice]);
});

it("lets go of every runner the removal signed out: a phone's app and its screen helper alike", async () => {
  bumped.length = 0;
  const app = createId("runner");
  const helper = createId("runner");
  const phone = removal(undefined, [app, helper]);
  await phone.finish();
  expect(phone.revoke.mock.calls).toEqual([[app], [helper]]);
  expect(phone.detachRunner.mock.calls).toEqual([
    [app, "revoked"],
    [helper, "revoked"],
  ]);
});

it("checks whether another login joined a device before signing it out", async () => {
  const owner = createId("user");
  const caller = createId("authSession");
  const other = createId("authSession");
  const revokeDeviceSession = vi.fn(async () => ({ endedSessionIds: [other] }));
  deviceSignedOutWith.mockResolvedValue({ runnerId: createId("runner") });
  const dependencies = {
    store: { database: {}, revokeDeviceSession },
    authenticator: { identity: { announceSessionsEnded: vi.fn() } },
  };
  const signOut = (id: AuthSessionId | null) =>
    signOutDeviceSession(dependencies as never, { userId: owner, sessionId: id }, other);
  await expect(signOut(caller)).rejects.toMatchObject({
    code: "conflict",
    reason: "device-sign-out",
    message: expect.stringContaining("Devices"),
  });
  await expect(signOut(null)).rejects.toMatchObject({ code: "conflict" });
  expect(revokeDeviceSession).not.toHaveBeenCalled();
  // A main computer's login can end without removing that computer.
  deviceSignedOutWith.mockResolvedValue(null);
  await signOut(caller);
  await signOut(other);
  expect(revokeDeviceSession).toHaveBeenCalledTimes(2);
});
