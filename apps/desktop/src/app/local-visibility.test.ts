import { EventEmitter } from "node:events";
import type { PowerMonitor } from "electron";
import { describe, expect, it, vi } from "vitest";
import { DesktopLocalVisibility } from "./local-visibility.js";

function fixture(initial = "active", platform: NodeJS.Platform = "darwin") {
  const power = Object.assign(new EventEmitter(), {
    getSystemIdleState: vi.fn(() => initial),
  });
  const notifications = new Map<string, () => void>();
  const names: string[] = [];
  const visibility = new DesktopLocalVisibility(
    power as unknown as PowerMonitor,
    {
      subscribeWorkspaceNotification: (name, listener) => {
        if (!name) throw Error("Expected a named notification");
        notifications.set(name, () => listener(name, {}, ""));
        return names.push(name);
      },
      unsubscribeWorkspaceNotification: (id) => {
        notifications.delete(names[id - 1]!);
      },
    },
    platform,
  );
  const snapshot = () => [
    visibility.getSnapshot(),
    visibility.screenLock.isLocked(),
    visibility.macSession.getSnapshot(),
  ];
  return { power, notifications, visibility, snapshot };
}

describe("local display, capture and Mac session state", () => {
  it("keeps a dark display independent from a locked screen and from session changes", () => {
    const { power, notifications, snapshot, visibility } = fixture();
    const changed = vi.fn();
    visibility.macSession.subscribe(changed);
    expect(snapshot()).toEqual([true, false, "interactive"]);
    notifications.get("NSWorkspaceScreensDidSleepNotification")!();
    expect(snapshot()).toEqual([false, false, "interactive"]);
    expect(changed).not.toHaveBeenCalled();
    power.emit("lock-screen");
    notifications.get("NSWorkspaceScreensDidWakeNotification")!();
    expect(snapshot()).toEqual([false, true, "locked"]);
    power.emit("user-did-resign-active");
    expect(snapshot()).toEqual([false, true, "inactive"]);
    power.emit("unlock-screen");
    expect(snapshot()).toEqual([false, false, "inactive"]);
    power.emit("user-did-become-active");
    expect(snapshot()).toEqual([true, false, "interactive"]);
    expect(changed.mock.calls.flat()).toEqual(["locked", "inactive", "interactive"]);
    visibility.dispose();
    expect(notifications.size).toBe(0);
    expect(power.eventNames()).toEqual([]);
  });

  it.each(["darwin", "win32"] as const)(
    "resamples capture on %s before the viewer sees the unlock",
    (platform) => {
      const { power, snapshot, visibility } = fixture("locked", platform);
      expect(snapshot()).toEqual([false, true, "locked"]);
      power.emit("suspend");
      expect(snapshot()).toEqual([false, true, "inactive"]);
      power.getSystemIdleState.mockReturnValue("idle");
      power.emit("resume");
      expect(snapshot()).toEqual([false, false, "interactive"]);
      power.emit("unlock-screen");
      expect(snapshot()).toEqual([true, false, "interactive"]);
      visibility.dispose();
    },
  );

  it("recovers a transient unknown on demand and does no sampling per active read", () => {
    const { power, visibility } = fixture("unknown");
    const changed = vi.fn();
    visibility.macSession.subscribe(changed);
    expect(visibility.macSession.getSnapshot()).toBe("unknown");
    power.getSystemIdleState.mockReturnValue("active");
    for (let n = 0; n < 1000; ++n) visibility.macSession.getSnapshot();
    expect(power.getSystemIdleState).toHaveBeenCalledTimes(3);
    expect(changed.mock.calls.flat()).toEqual(["interactive"]);
    visibility.dispose();
  });

  it("does not multiply OS subscriptions or collapse a rapid lock and unlock", () => {
    const { power, visibility } = fixture();
    const changed = vi.fn();
    const detach = visibility.macSession.subscribe(changed);
    visibility.screenLock.subscribe(vi.fn());
    expect(power.listenerCount("lock-screen")).toBe(1);
    for (let n = 0; n < 1000; ++n) {
      power.emit("lock-screen");
      power.emit("lock-screen");
      power.emit("unlock-screen");
      power.emit("unlock-screen");
    }
    detach();
    power.emit("lock-screen");
    expect(changed).toHaveBeenCalledTimes(2000);
    visibility.dispose();
  });
});
