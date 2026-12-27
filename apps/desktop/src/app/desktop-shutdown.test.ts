import { EventEmitter } from "node:events";
import type { App, PowerMonitor } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DesktopShutdown,
  desktopShutdownTimeoutMs,
  desktopUpdateHandoffTimeoutMs,
} from "./desktop-shutdown.js";

type ProcessEvent = "SIGINT" | "SIGTERM" | "exit";
let signals: Map<ProcessEvent, ReturnType<typeof process.listeners>>;
beforeEach(() => {
  signals = new Map(
    (["SIGINT", "SIGTERM", "exit"] as const).map((name) => [name, process.listeners(name)]),
  );
  vi.useFakeTimers();
});
afterEach(() => {
  for (const [name, existing] of signals)
    for (const listener of process.listeners(name))
      if (!existing.includes(listener)) process.removeListener(name, listener);
  vi.useRealTimers();
});
function fixture(hideWindow?: () => void, beforeExit?: (settled: boolean) => void) {
  const application = Object.assign(new EventEmitter(), { exit: vi.fn() });
  const log = vi.fn();
  const shutdown = new DesktopShutdown({
    application: application as unknown as Pick<App, "on" | "once" | "exit">,
    power: new EventEmitter() as unknown as Pick<PowerMonitor, "on">,
    log,
    ...(hideWindow ? { hideWindow } : {}),
    ...(beforeExit ? { beforeExit } : {}),
  });
  return { application, log, shutdown };
}
/** The `exit` listeners added since the test began, which a test runs instead of exiting. */
function addedExitListeners(): (() => void)[] {
  const existing = signals.get("exit") ?? [];
  return process
    .listeners("exit")
    .filter((listener) => !existing.includes(listener))
    .map((listener) => () => listener.call(process, 0));
}
it.each(["SIGTERM", "SIGINT"] as const)(
  "takes %s back from Electron once the app is ready, and hears it once",
  async (signal) => {
    const { application, log } = fixture();
    const taken = vi.spyOn(process, "on");
    application.emit("ready");
    // Failure mode: Electron calls the signal a person's Quit, and a waiting update still installs.
    expect(taken).toHaveBeenCalledWith(signal, expect.any(Function));
    taken.mockRestore();
    process.emit(signal);
    await vi.advanceTimersByTimeAsync(1);
    const asked = log.mock.calls.filter(([event]) => String(event).includes("shutdown.started"));
    expect(asked).toEqual([
      ["desktop.shutdown.started", expect.objectContaining({ reason: signal })],
    ]);
    expect(log).not.toHaveBeenCalledWith("desktop.shutdown.request-repeated", expect.anything());
  },
);
it("hides the window before any step takes away what its page depends on", async () => {
  const calls: string[] = [];
  const { shutdown } = fixture(() => calls.push("hide"));
  shutdown.add({
    component: "earliest",
    step: "stop",
    order: -1_000,
    timeoutMs: 100,
    stop: () => {
      calls.push("stop");
    },
  });
  shutdown.request("before-quit");
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toEqual(["hide", "stop"]);
});
it.each([500, 60_000])(
  "a hung cleanup bounded at %s ms aborts and still dispatches every later owner before the quit deadline",
  async (timeoutMs) => {
    const { shutdown, application, log } = fixture();
    let signal: AbortSignal | undefined;
    shutdown.add({
      component: "injected",
      step: "never-settles",
      order: 10,
      timeoutMs,
      stop: (value) => {
        signal = value;
        return new Promise<void>(() => undefined);
      },
    });
    const stopped: string[] = [];
    for (const [order, component] of [
      "remote-access",
      "local-runners",
      "messaging",
      "browser",
      "runner",
      "host",
      "postgresql",
    ].entries())
      shutdown.add({
        component,
        step: "stop",
        order: 20 + order,
        timeoutMs: 1000,
        stop: () => {
          stopped.push(component);
        },
      });
    shutdown.request("test");
    expect(shutdown.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(Math.min(timeoutMs, desktopShutdownTimeoutMs - 500));
    expect(signal?.aborted).toBe(true);
    expect(stopped).toEqual([
      "remote-access",
      "local-runners",
      "messaging",
      "browser",
      "runner",
      "host",
      "postgresql",
    ]);
    expect(application.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(log).toHaveBeenCalledWith("desktop.shutdown.finished", {
      failed: true,
      elapsedMs: Math.min(timeoutMs, desktopShutdownTimeoutMs - 500),
    });
    expect(vi.getTimerCount()).toBe(0);
  },
);
it.each([
  ["while it stops", false],
  ["before the quit", true],
])(
  "lets what must not be cut short finish, when that is said %s, with every other limit kept",
  async (_when, early) => {
    const { shutdown, application, log } = fixture();
    let cut = false;
    if (early) shutdown.allowLonger(50_000);
    shutdown.add({
      component: "local-runners",
      step: "stop",
      order: 10,
      timeoutMs: 8_000,
      stop: async (signal) => {
        signal.addEventListener("abort", () => (cut = true));
        if (!early) shutdown.allowLonger(50_000);
        await new Promise((resolve) => setTimeout(resolve, 45_000));
      },
    });
    shutdown.add({
      component: "personal",
      step: "stop",
      order: 20,
      timeoutMs: 22_000,
      stop: () => new Promise<void>(() => undefined),
    });
    shutdown.request("test");
    await vi.advanceTimersByTimeAsync(45_000);
    expect(cut).toBe(false);
    expect(application.exit).not.toHaveBeenCalled();
    // The next one hangs: 22 seconds from when the first might have ended.
    await vi.advanceTimersByTimeAsync(26_999);
    expect(application.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(application.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(log).not.toHaveBeenCalledWith("desktop.shutdown.deadline", expect.anything());
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("still ends a quit that takes longer than it was allowed", async () => {
  const { shutdown, application } = fixture();
  shutdown.add({
    component: "local-runners",
    step: "stop",
    order: 10,
    timeoutMs: 60_000,
    stop: () => {
      shutdown.allowLonger(50_000);
      return new Promise<void>(() => undefined);
    },
  });
  shutdown.request("test");
  await vi.advanceTimersByTimeAsync(50_000 + desktopShutdownTimeoutMs - 501);
  expect(application.exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(application.exit).toHaveBeenCalledExactlyOnceWith(1);
});
it("aggregate disposal errors retain every cause, continue cleanup, and repeated quit never cancels or repeats cleanup", async () => {
  const { shutdown, application, log } = fixture();
  const fail = vi.fn(() => {
    throw new AggregateError(
      [
        new Error("injected browser disposal failure", {
          cause: new Error("injected native cause"),
        }),
        new Error("injected second cause"),
      ],
      "injected shutdown failure",
    );
  });
  const finish = vi.fn();
  shutdown.add({ component: "browser", step: "stop", order: 10, timeoutMs: 1000, stop: fail });
  shutdown.add({ component: "host", step: "stop", order: 20, timeoutMs: 1000, stop: finish });
  shutdown.request("first");
  shutdown.request("again");
  await vi.advanceTimersByTimeAsync(0);
  expect(fail).toHaveBeenCalledOnce();
  expect(finish).toHaveBeenCalledOnce();
  for (const phrase of [
    "injected browser disposal failure",
    "injected native cause",
    "injected second cause",
  ])
    expect(
      log.mock.calls.some(
        ([event, fields]) =>
          event === "desktop.shutdown.step.failed" && String(fields.message).includes(phrase),
      ),
    ).toBe(true);
  expect(log).toHaveBeenCalledWith("desktop.shutdown.request-repeated", { reason: "again" });
  expect(application.exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])(
  "update shutdown cleans up before handoff and bounds Squirrel termination (throws=%s)",
  async (throws) => {
    const { shutdown, application } = fixture();
    const sequence: string[] = [];
    shutdown.add({
      component: "personal",
      step: "stop",
      order: 10,
      timeoutMs: 1000,
      stop: () => {
        sequence.push("children-stopped");
      },
    });
    const install = () => {
      sequence.push("windows-destroyed-and-install");
      application.emit("before-quit", { preventDefault: prevented });
      if (throws) throw new Error("private URL must not be logged");
    };
    const prevented = vi.fn();
    const result = shutdown.requestUpdate(install);
    const failure = expect(result).rejects.toThrow("handoff failed");
    shutdown.request("repeated");
    await vi.advanceTimersByTimeAsync(0);
    expect(sequence).toEqual(["children-stopped", "windows-destroyed-and-install"]);
    expect(prevented).not.toHaveBeenCalled();
    if (!throws) expect(application.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(desktopUpdateHandoffTimeoutMs);
    await failure;
    expect(application.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("never hands off to the updater for a quit that did not ask to install", async () => {
  const { shutdown, application } = fixture();
  const recover = vi.fn();
  shutdown.setUpdateRecovery(recover);
  shutdown.request("quit-completely");
  await vi.advanceTimersByTimeAsync(1);
  expect(application.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(recover).not.toHaveBeenCalled();
});

it.each([
  ["SIGTERM", (_power: EventEmitter) => process.emit("SIGTERM")],
  ["system shutdown", (power: EventEmitter) => power.emit("shutdown", { preventDefault: vi.fn() })],
])(
  "lets %s during an update's cleanup end the session with no install or relaunch",
  async (_name, terminate) => {
    const application = Object.assign(new EventEmitter(), { exit: vi.fn() });
    const power = new EventEmitter();
    const shutdown = new DesktopShutdown({
      application: application as unknown as Pick<App, "on" | "once" | "exit">,
      power: power as unknown as Pick<PowerMonitor, "on">,
      log: vi.fn(),
    });
    const recover = vi.fn();
    shutdown.setUpdateRecovery(recover);
    let release!: () => void;
    shutdown.add({
      component: "personal",
      step: "stop",
      order: 1,
      timeoutMs: 1_000,
      stop: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    const install = vi.fn();
    const updating = shutdown.requestUpdate(install);
    const rejected = expect(updating).rejects.toThrow(
      /ended the app before the update could finish/,
    );
    await vi.advanceTimersByTimeAsync(0);
    terminate(power);
    release();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(install).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    expect(application.exit).toHaveBeenCalledExactlyOnceWith(0);
  },
);

it.each(["throw", "reject", "watchdog"])(
  "relaunches the Personal stack after a failed update handoff before Squirrel is armed (%s)",
  async (failure) => {
    const { shutdown, application, log } = fixture();
    const calls: string[] = [];
    const recover = vi.fn(() => calls.push("relaunch"));
    shutdown.setUpdateRecovery(recover);
    shutdown.add({
      component: "personal",
      step: "stop",
      order: 1,
      timeoutMs: 100,
      stop: () => {
        calls.push("stop");
      },
    });
    const result = shutdown.requestUpdate(() => {
      calls.push("install");
      if (failure === "throw")
        throw new Error("https://private.example/secret must never be logged");
      if (failure === "reject")
        return Promise.reject(new Error("https://private.example/secret must never be logged"));
      return undefined;
    });
    const rejected = expect(result).rejects.toThrow("handoff failed");
    await vi.advanceTimersByTimeAsync(failure === "watchdog" ? desktopUpdateHandoffTimeoutMs : 0);
    await rejected;
    expect(calls).toEqual(["stop", "install", "relaunch"]);
    expect(recover).toHaveBeenCalledOnce();
    expect(application.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private.example");
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("still installs the update when a step had to be forced to stop", async () => {
  const { shutdown, application, log } = fixture();
  const recover = vi.fn();
  shutdown.setUpdateRecovery(recover);
  shutdown.add({
    component: "runner",
    step: "graceful",
    order: 1,
    timeoutMs: 100,
    stop: () =>
      Promise.reject(new Error("Couldn't confirm that one task on this computer stopped.")),
  });
  const install = vi.fn(({ markArmed }: { markArmed(): void }) => markArmed());
  void shutdown.requestUpdate(install);
  await vi.advanceTimersByTimeAsync(1);
  expect(install).toHaveBeenCalledOnce();
  expect(recover).not.toHaveBeenCalled();
  expect(application.exit).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith("desktop.shutdown.update-after-forced-stop", {});
});

it("gives Squirrel handoff its own timeout budget separate from shutdown steps", async () => {
  const { shutdown, application } = fixture();
  const recover = vi.fn();
  shutdown.setUpdateRecovery(recover);
  shutdown.add({
    component: "personal",
    step: "stop",
    order: 1,
    timeoutMs: 25_000,
    stop: () => new Promise<void>((resolve) => setTimeout(resolve, 20_000)),
  });
  const result = shutdown.requestUpdate(() => undefined);
  const rejected = expect(result).rejects.toThrow("handoff failed");
  // Shutdown took 20s; advancing another 20s (40s total > 30s shutdown budget) must NOT fire early.
  await vi.advanceTimersByTimeAsync(40_000);
  expect(application.exit).not.toHaveBeenCalled();
  expect(recover).not.toHaveBeenCalled();
  // Once the full 90s handoff budget elapses after shutdown finishes, recovery runs.
  await vi.advanceTimersByTimeAsync(desktopUpdateHandoffTimeoutMs - 20_000);
  await rejected;
  expect(recover).toHaveBeenCalledOnce();
  expect(application.exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["reject", "watchdog"])(
  "never relaunches the old app once Squirrel has armed ShipIt (%s)",
  async (failure) => {
    const { shutdown, application } = fixture();
    const recover = vi.fn();
    shutdown.setUpdateRecovery(recover);
    const result = shutdown.requestUpdate(({ markArmed }) => {
      markArmed();
      if (failure === "reject") return Promise.reject(new Error("late error"));
      return undefined;
    });
    const rejected = expect(result).rejects.toThrow("handoff failed");
    await vi.advanceTimersByTimeAsync(failure === "watchdog" ? desktopUpdateHandoffTimeoutMs : 0);
    await rejected;
    expect(recover).not.toHaveBeenCalled();
    expect(application.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

describe("an installer already waiting for the app to exit", () => {
  const waiting = () => ({ cancel: vi.fn(), reopen: vi.fn() });

  it.each(["handoff deadline", "failed handoff"])(
    "opens the app after the install when it exits at the %s",
    async (exit) => {
      const { shutdown, application } = fixture();
      const recover = vi.fn();
      const installer = waiting();
      shutdown.setUpdateRecovery(recover);
      const result = shutdown.requestUpdate(
        () =>
          exit === "failed handoff"
            ? Promise.reject(new Error("native error"))
            : new Promise<void>(() => undefined),
        installer,
      );
      const rejected = expect(result).rejects.toThrow("handoff failed");
      await vi.advanceTimersByTimeAsync(
        exit === "failed handoff" ? 0 : desktopUpdateHandoffTimeoutMs,
      );
      await rejected;
      // Relaunching the old version here would stop the installer; it opens the new one instead.
      expect(recover).not.toHaveBeenCalled();
      expect(installer.reopen).toHaveBeenCalled();
      expect(installer.cancel).not.toHaveBeenCalled();
      expect(application.exit).toHaveBeenCalledExactlyOnceWith(1);
    },
  );

  it("leaves the way back even to the updater's own quit, whose install may still fail", async () => {
    const { shutdown } = fixture();
    const installer = waiting();
    const install = vi.fn(() => expect(installer.reopen).toHaveBeenCalledOnce());
    void shutdown.requestUpdate(install, installer);
    await vi.advanceTimersByTimeAsync(1);
    expect(install).toHaveBeenCalledOnce();
  });

  it("takes the update back when the system ends the session during the handoff", async () => {
    const { shutdown, application } = fixture();
    const installer = waiting();
    const result = shutdown.requestUpdate(() => new Promise<void>(() => undefined), installer);
    const rejected = expect(result).rejects.toThrow(/ended the app before/);
    await vi.advanceTimersByTimeAsync(1);
    shutdown.terminate("system-shutdown");
    await rejected;
    expect(installer.cancel).toHaveBeenCalledOnce();
    expect(application.exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("takes the update back when the system ends the session during the shutdown", async () => {
    const { shutdown, application } = fixture();
    const installer = waiting();
    const install = vi.fn();
    shutdown.add({
      component: "personal",
      step: "stop",
      order: 1,
      timeoutMs: 5_000,
      stop: () => new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
    });
    const result = shutdown.requestUpdate(install, installer);
    const rejected = expect(result).rejects.toThrow(/ended the app before/);
    await vi.advanceTimersByTimeAsync(500);
    shutdown.terminate("system-shutdown");
    await vi.advanceTimersByTimeAsync(500);
    await rejected;
    expect(install).not.toHaveBeenCalled();
    expect(installer.cancel).toHaveBeenCalledOnce();
    expect(installer.cancel.mock.invocationCallOrder[0]).toBeLessThan(
      application.exit.mock.invocationCallOrder[0]!,
    );
    expect(installer.reopen).not.toHaveBeenCalled();
    expect(application.exit).toHaveBeenCalledExactlyOnceWith(0);
  });
});

it("exits cleanly on SIGTERM during unarmed handoff without relaunching or waiting for watchdog", async () => {
  const { shutdown, application } = fixture();
  const recover = vi.fn();
  shutdown.setUpdateRecovery(recover);
  const result = shutdown.requestUpdate(() => new Promise<void>(() => undefined));
  const rejected = expect(result).rejects.toThrow(/ended the app before the update could finish/);
  await vi.advanceTimersByTimeAsync(0);
  process.emit("SIGTERM");
  await rejected;
  expect(recover).not.toHaveBeenCalled();
  expect(application.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("adds nothing to the process's exit unless asked to", () => {
  fixture();
  expect(addedExitListeners()).toEqual([]);
});

it.each([
  { name: "a quit whose every step finished", fails: false, settled: true },
  { name: "a quit with a step that had to be forced", fails: true, settled: false },
])("tells the exit hook about $name", async ({ fails, settled }) => {
  const beforeExit = vi.fn();
  const { shutdown, application } = fixture(undefined, beforeExit);
  shutdown.add({
    component: "host",
    step: "stop",
    order: 1,
    timeoutMs: 100,
    stop: () => (fails ? Promise.reject(new Error("still running")) : undefined),
  });
  const [exit] = addedExitListeners();
  shutdown.request("before-quit");
  await vi.advanceTimersByTimeAsync(1);
  expect(application.exit).toHaveBeenCalledExactlyOnceWith(fails ? 1 : 0);
  exit!();
  expect(beforeExit).toHaveBeenCalledExactlyOnceWith(settled);
});

it("tells the exit hook nothing settled when the process exits before cleanup finishes", () => {
  const beforeExit = vi.fn();
  fixture(undefined, beforeExit);
  addedExitListeners()[0]!();
  expect(beforeExit).toHaveBeenCalledExactlyOnceWith(false);
});

it("counts an update handoff as settled: the app the updater relaunches is this process's child", async () => {
  const beforeExit = vi.fn();
  const { shutdown } = fixture(undefined, beforeExit);
  shutdown.add({
    component: "runner",
    step: "graceful",
    order: 1,
    timeoutMs: 100,
    stop: () => Promise.reject(new Error("forced")),
  });
  void shutdown.requestUpdate(({ markArmed }) => markArmed());
  await vi.advanceTimersByTimeAsync(1);
  addedExitListeners()[0]!();
  expect(beforeExit).toHaveBeenCalledExactlyOnceWith(true);
});

it("quits for the system ending the session as it does for SIGTERM, with no update handoff", async () => {
  const { shutdown, application, log } = fixture();
  const recover = vi.fn();
  shutdown.setUpdateRecovery(recover);
  const result = shutdown.requestUpdate(() => new Promise<void>(() => undefined));
  const rejected = expect(result).rejects.toThrow(/ended the app before the update could finish/);
  await vi.advanceTimersByTimeAsync(0);
  shutdown.terminate("windows-session-end");
  await rejected;
  expect(log).toHaveBeenCalledWith("desktop.shutdown.request-repeated", {
    reason: "windows-session-end",
  });
  expect(recover).not.toHaveBeenCalled();
  expect(application.exit).toHaveBeenCalledExactlyOnceWith(0);
});
