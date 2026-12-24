import type { DevicePermissionState, MacPermission } from "@opensteer/core";
import type { DesktopPermissionGuide } from "@opensteer/protocol/desktop";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PermissionHolder } from "./device-permissions.js";
import { PermissionGuide } from "./permission-guide.js";
import type { SystemSettingsView, WatchSystemSettings } from "./system-settings.js";

const settings = { x: 300, y: 100, width: 715, height: 620 };
const inFront: SystemSettingsView = {
  asking: false,
  away: false,
  open: true,
  picker: null,
  sheets: [],
  window: settings,
};
const picker = { x: 217, y: 128, width: 880, height: 448 };
const reopen = { x: 520, y: 293, width: 260, height: 236 };
const howMuch = { x: 390, y: 160, width: 540, height: 338 };
const whatItMeans = { x: 390, y: 160, width: 540, height: 620 };

const plugin = "com.opensteer.plugin.apple-messages";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Everything already due, without a moment passing. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function harness(options: { readonly asksHowMuch?: boolean } = {}) {
  const held: Partial<Record<MacPermission, DevicePermissionState>> = {};
  const state = vi.fn(
    async (permission: MacPermission, _holder?: PermissionHolder): Promise<DevicePermissionState> =>
      held[permission] ?? "denied",
  );
  const request = vi.fn(state.getMockImplementation());
  const openSettings = vi.fn(async (_permission: MacPermission) => undefined);
  const finished = vi.fn();
  const log = vi.fn();
  const window = {
    close: vi.fn(),
    follow: vi.fn<(view: SystemSettingsView | null, drag: boolean) => void>(),
    open: vi.fn(async () => undefined),
  };
  const watches: (Parameters<WatchSystemSettings>[0] & { readonly stop: () => void })[] = [];
  const guide = new PermissionGuide({
    app: async (permission, plugin) => ({
      file: `/Apps/${plugin ?? permission}.app`,
      name: `App for ${plugin ?? permission}`,
    }),
    asksHowMuch: options.asksHowMuch ?? false,
    finished,
    icon: async () => "icon",
    log,
    openSettings,
    permissions: { request, state },
    watch: (listener) => {
      const watch = { ...listener, stop: vi.fn() };
      watches.push(watch);
      return watch;
    },
    window,
  });
  const shown: (DesktopPermissionGuide | null)[] = [];
  guide.subscribe((next) => shown.push(next));
  return {
    finished,
    guide,
    held,
    log,
    openSettings,
    request,
    /** System Settings as it now stands. */
    see: (view: Partial<SystemSettingsView> = {}) =>
      watches.at(-1)?.changed({ ...inFront, ...view }),
    shown,
    state,
    step: () => {
      const current = guide.current();
      return current && `${current.permission}: ${current.step}`;
    },
    steps: () => shown.map((next) => next && `${next.permission}: ${next.step}`),
    watches,
    window,
  };
}

/** Nothing is left that could open, look or run again. */
function expectEnded({ guide, watches, window }: ReturnType<typeof harness>): void {
  expect(guide.current()).toBeNull();
  expect(guide.dragItem()).toBeNull();
  for (const watch of watches) expect(watch.stop).toHaveBeenCalled();
  expect(window.close).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
}

describe("PermissionGuide", () => {
  it("takes the person through each permission in order, noticing every one, and closes", async () => {
    const mac = harness();
    await mac.guide.turnOn(["accessibility", "screen-recording"]);
    await settle();
    mac.see();
    expect(mac.openSettings.mock.calls).toEqual([["screen-recording"]]);
    expect(mac.guide.current()).toEqual({
      app: { iconPng: "icon", name: "App for screen-recording" },
      permission: "screen-recording",
      permissions: [
        { on: false, permission: "screen-recording" },
        { on: false, permission: "accessibility" },
      ],
      step: "drag",
    });

    mac.held["screen-recording"] = "granted";
    await pass(700);
    expect(mac.step()).toBe("screen-recording: done");
    expect(mac.guide.current()?.permissions[0]).toEqual({
      on: true,
      permission: "screen-recording",
    });
    await pass(1_250);
    expect(mac.step()).toBe("accessibility: drag");

    mac.held.accessibility = "granted";
    await pass(700);
    expect(mac.step()).toBe("accessibility: done");
    expect(mac.window.close).not.toHaveBeenCalled();
    await pass(1_250);

    expect(mac.steps()).toEqual([
      "screen-recording: drag",
      "screen-recording: done",
      "accessibility: drag",
      "accessibility: done",
      null,
    ]);
    expect(mac.openSettings.mock.calls).toEqual([["screen-recording"], ["accessibility"]]);
    expect(mac.watches).toHaveLength(1);
    expect(mac.finished).toHaveBeenCalledOnce();
    expectEnded(mac);
  });

  it.each([
    ["26 to 27.2", "screen-recording", false, "drag"],
    ["26 to 27.2", "accessibility", false, "drag"],
    ["26 to 27.2", "full-disk-access", false, "switch"],
    ["27.3", "screen-recording", true, "switch"],
    ["27.3", "accessibility", true, "add"],
    ["27.3", "full-disk-access", true, "open"],
  ] as const)(
    "on macOS %s starts %s at what its page takes",
    async (_version, permission, asksHowMuch, step) => {
      const mac = harness({ asksHowMuch });
      await mac.guide.turnOn([permission]);
      await pass(2_000);
      expect(mac.step()).toBe(`${permission}: ${step}`);
      // The link to a row among others is opened twice, or the row may not be in sight.
      expect(mac.openSettings.mock.calls).toEqual(
        step === "open" ? [[permission], [permission]] : [[permission]],
      );
      // From 27.3 asking is what lists the app; before it, the drag or having looked does.
      expect(mac.request.mock.calls).toEqual(asksHowMuch ? [[permission, null]] : []);
      mac.guide.close();
    },
  );

  it("skips what is on already, and opens nothing when all of it is", async () => {
    const mac = harness();
    mac.held["screen-recording"] = "granted";
    await mac.guide.turnOn(["screen-recording", "accessibility"]);
    await settle();
    expect(mac.openSettings.mock.calls).toEqual([["accessibility"]]);
    expect(mac.guide.current()?.permissions).toEqual([
      { on: true, permission: "screen-recording" },
      { on: false, permission: "accessibility" },
    ]);
    mac.guide.close();

    const on = harness();
    on.held["screen-recording"] = "granted";
    await on.guide.turnOn(["screen-recording"]);
    await settle();
    expect(on.openSettings).not.toHaveBeenCalled();
    expect(on.window.open).not.toHaveBeenCalled();
    expect(on.watches).toEqual([]);
    expect(on.finished).not.toHaveBeenCalled();
  });

  it("has macOS ask its own questions where it has them, with no guide", async () => {
    const mac = harness();
    for (const permission of ["contacts", "calendars", "reminders", "automation"] as const)
      mac.held[permission] = "requestable";
    const answers: (() => void)[] = [];
    mac.request.mockImplementation(
      () => new Promise((resolve) => answers.push(() => resolve("denied"))),
    );
    await mac.guide.turnOn(["automation", "reminders", "calendars", "contacts"], plugin);
    for (const expected of ["contacts", "calendars", "reminders", "automation"]) {
      await settle();
      // One question at a time, and Don't Allow moves on as Allow does.
      expect(mac.request.mock.lastCall).toEqual([expected, plugin]);
      answers.at(-1)?.();
    }
    await settle();
    expect(answers).toHaveLength(4);
    expect(mac.openSettings).not.toHaveBeenCalled();
    expect(mac.window.open).not.toHaveBeenCalled();
    expect(mac.shown).toEqual([null]);
    expect(mac.watches).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("goes to System Settings for one the person refused, which macOS won't ask again", async () => {
    const mac = harness();
    mac.held.contacts = "denied";
    await mac.guide.turnOn(["contacts"], plugin);
    await settle();
    expect(mac.request).not.toHaveBeenCalled();
    expect(mac.openSettings).toHaveBeenCalledExactlyOnceWith("contacts");
    expect(mac.step()).toBe("contacts: switch");
    // In the list it is the plugin's own app, not Opensteer.
    expect(mac.guide.current()).toMatchObject({ app: { name: `App for ${plugin}` }, plugin: true });
    mac.guide.close();
  });

  it("shows the page again when asked for what it is already showing", async () => {
    const mac = harness();
    await mac.guide.turnOn(["screen-recording", "accessibility"]);
    await settle();
    await mac.guide.turnOn(["screen-recording"]);
    await settle();
    expect(mac.openSettings.mock.calls).toEqual([["screen-recording"], ["screen-recording"]]);
    expect(mac.window.open).toHaveBeenCalledOnce();
    expect(mac.window.close).not.toHaveBeenCalled();
    expect(mac.watches).toHaveLength(1);
    expect(mac.guide.current()?.permissions).toHaveLength(2);
    mac.guide.close();
  });

  it.each([
    { asked: ["accessibility"], begins: "accessibility: drag" },
    { asked: ["screen-recording", "full-disk-access"], begins: "screen-recording: drag" },
  ] as const)(
    "begins again for $asked, which it was not going through",
    async ({ asked, begins }) => {
      const mac = harness();
      await mac.guide.turnOn(["screen-recording"]);
      await settle();
      await mac.guide.turnOn(asked);
      await settle();
      expect(mac.step()).toBe(begins);
      expect(mac.guide.current()?.permissions.map(({ permission }) => permission)).toEqual(asked);
      expect(mac.watches.map(({ stop }) => vi.mocked(stop).mock.calls.length)).toEqual([1, 0]);
      expect(mac.window.close).toHaveBeenCalledOnce();
      mac.guide.close();
      expectEnded(mac);
    },
  );

  it("ends when the person closes System Settings or the guide, and opens nothing more", async () => {
    for (const end of ["settings", "guide"] as const) {
      const mac = harness();
      await mac.guide.turnOn(["screen-recording", "accessibility"]);
      await settle();
      // Opening takes macOS a moment; that it isn't open yet is not the person closing it.
      mac.see({ open: false, window: null });
      expect(mac.step()).toBe("screen-recording: drag");
      mac.see();
      if (end === "settings") mac.see({ open: false, window: null });
      else mac.guide.close();
      // Closed, its switch is looked at once more: they may just have used it.
      await settle();
      expectEnded(mac);

      mac.held["screen-recording"] = "granted";
      mac.state.mockClear();
      await pass(60_000);
      expect(mac.state).not.toHaveBeenCalled();
      expect(mac.openSettings).toHaveBeenCalledOnce();
      expect(mac.finished).not.toHaveBeenCalled();
      expect(mac.log).not.toHaveBeenCalled();
    }
  });

  it.each([
    "before it was noticed",
    "while its app started again",
    "after it was noticed",
  ] as const)(
    "goes on to macOS's questions when System Settings is closed with the switch on, %s",
    async (closed) => {
      const mac = harness();
      mac.held.contacts = "requestable";
      mac.held.automation = "requestable";
      await mac.guide.turnOn(["full-disk-access", "contacts", "automation"], plugin);
      await settle();
      mac.see();
      mac.held["full-disk-access"] = "granted";
      if (closed === "after it was noticed") await pass(700);
      if (closed === "while its app started again")
        mac.state.mockRejectedValueOnce(new Error("The plugin is finishing something."));
      mac.see({ open: false, window: null });
      await pass(700 + 1_250);
      expect(mac.request.mock.calls).toEqual([
        ["contacts", plugin],
        ["automation", plugin],
      ]);
      expect(mac.openSettings).toHaveBeenCalledOnce();
      // There is no System Settings to come back from.
      expect(mac.finished).not.toHaveBeenCalled();
      expectEnded(mac);
    },
  );

  it("stops looking in the end when the app can't say, once System Settings is closed", async () => {
    const mac = harness();
    await mac.guide.turnOn(["full-disk-access", "contacts"], plugin);
    await settle();
    mac.see();
    mac.state.mockRejectedValue(new Error("The app did not start."));
    mac.see({ open: false, window: null });
    await pass(60_000);
    expect(mac.guide.current()).not.toBeNull();
    await pass(70_000);
    expect(mac.request).not.toHaveBeenCalled();
    expectEnded(mac);
  });

  it("asks the rest when one could not be asked", async () => {
    const mac = harness();
    for (const permission of ["contacts", "automation"] as const)
      mac.held[permission] = "requestable";
    mac.request.mockRejectedValueOnce(new Error("The app closed its connection."));
    await mac.guide.turnOn(["contacts", "automation"], plugin);
    await settle();
    expect(mac.request.mock.calls).toEqual([
      ["contacts", plugin],
      ["automation", plugin],
    ]);
    expect(mac.log).toHaveBeenCalledExactlyOnceWith("desktop.permission-guide.failed", {
      message: "The app closed its connection.",
      stage: "contacts",
    });
    expectEnded(mac);
  });

  it("starts nothing once closed, or asked for again, while permissions are still read", async () => {
    const mac = harness();
    const answers: (() => void)[] = [];
    mac.state.mockImplementation(
      () => new Promise((resolve) => answers.push(() => resolve("requestable"))),
    );
    const closed = mac.guide.turnOn(["contacts", "automation"], plugin);
    mac.guide.close();
    answers.shift()?.();
    await closed;
    await settle();
    expect(answers).toEqual([]);
    expect(mac.request).not.toHaveBeenCalled();
    expect(mac.openSettings).not.toHaveBeenCalled();
    expect(mac.watches).toEqual([]);

    const first = mac.guide.turnOn(["accessibility"]);
    const second = mac.guide.turnOn(["accessibility"]);
    for (const answer of answers.splice(0)) answer();
    await Promise.all([first, second]);
    await settle();
    expect(mac.openSettings).toHaveBeenCalledOnce();
    expect(mac.watches).toHaveLength(1);
    mac.guide.close();
    expect(mac.watches[0]?.stop).toHaveBeenCalledOnce();
  });

  it("opens nothing after the person closes it while its window or its page is still opening", async () => {
    for (const slow of ["page", "window"] as const) {
      const mac = harness();
      let opened = (): void => undefined;
      const opening = () =>
        new Promise<undefined>((resolve) => (opened = () => resolve(undefined)));
      if (slow === "page") mac.openSettings.mockImplementation(opening);
      else mac.window.open.mockImplementation(opening);
      const asked = mac.guide.turnOn(["screen-recording", "accessibility"]);
      await settle();
      mac.guide.close();
      await asked;
      mac.held["screen-recording"] = "granted";
      opened();
      await pass(10_000);
      expect(mac.openSettings).toHaveBeenCalledOnce();
      expect(mac.window.open).toHaveBeenCalledTimes(slow === "page" ? 0 : 1);
      expect(mac.window.follow).not.toHaveBeenCalled();
      expectEnded(mac);
    }
  });

  it("tells the page it was asked from when what holds a permission can't be read", async () => {
    const mac = harness();
    mac.state.mockRejectedValueOnce(new Error("The helper did not start."));
    await expect(mac.guide.turnOn(["screen-recording"])).rejects.toThrow("did not start");
    expect(mac.openSettings).not.toHaveBeenCalled();
    expect(mac.guide.current()).toBeNull();
    // Asking again starts clean.
    await mac.guide.turnOn(["screen-recording"]);
    await settle();
    expect(mac.step()).toBe("screen-recording: drag");
    mac.guide.close();
  });

  it("says so when System Settings would not open, and leaves nothing behind", async () => {
    const mac = harness();
    mac.openSettings.mockRejectedValueOnce(new Error("no app opens this"));
    await expect(mac.guide.turnOn(["screen-recording"])).rejects.toThrow("no app opens this");
    await settle();
    expect(mac.shown.filter(Boolean)).toEqual([]);
    expectEnded(mac);
    await mac.guide.turnOn(["screen-recording"]);
    expect(mac.step()).toBe("screen-recording: drag");
    mac.guide.close();
  });

  it("keeps looking while the app that holds the permission restarts", async () => {
    const mac = harness();
    await mac.guide.turnOn(["accessibility"]);
    await settle();
    mac.state.mockRejectedValueOnce(new Error("The helper went away."));
    await pass(700);
    expect(mac.step()).toBe("accessibility: drag");
    mac.held.accessibility = "granted";
    await pass(700);
    expect(mac.step()).toBe("accessibility: done");
    mac.guide.close();
  });

  it("looks less often while the person is elsewhere or has paused", async () => {
    const mac = harness();
    await mac.guide.turnOn(["accessibility"]);
    await settle();
    const looksIn = async (ms: number) => {
      mac.state.mockClear();
      await pass(ms);
      return mac.state.mock.calls.length;
    };
    mac.see();
    expect(await looksIn(7_000)).toBe(10);
    mac.see({ away: true });
    await pass(3_000);
    expect(await looksIn(9_000)).toBe(3);
    mac.see();
    await pass(3_000);
    expect(await looksIn(7_000)).toBe(10);
    await pass(120_000);
    expect(await looksIn(9_000)).toBe(3);
    mac.guide.close();
    expect(await looksIn(60_000)).toBe(0);
  });

  it("follows System Settings, and draws the drag only while the step is to drag", async () => {
    const mac = harness();
    await mac.guide.turnOn(["screen-recording"]);
    await settle();
    expect(mac.window.follow).not.toHaveBeenCalled();
    mac.see();
    expect(mac.window.follow).toHaveBeenLastCalledWith(inFront, true);
    const moved = { ...inFront, window: { ...settings, x: 10 } };
    mac.see(moved);
    expect(mac.window.follow).toHaveBeenLastCalledWith(moved, true);
    mac.held["screen-recording"] = "granted";
    await pass(700);
    expect(mac.window.follow).toHaveBeenLastCalledWith(moved, false);
    mac.guide.close();
  });

  it("waits for macOS's question about reopening the app, which holds every other page", async () => {
    const mac = harness();
    await mac.guide.turnOn(["screen-recording", "accessibility"]);
    await settle();
    mac.see();
    mac.held["screen-recording"] = "granted";
    await pass(700);
    mac.see({ sheets: [reopen] });
    expect(mac.step()).toBe("screen-recording: done");
    await pass(1_250);
    expect(mac.step()).toBe("screen-recording: reopen");
    // However long the person takes to read it.
    await pass(60_000);
    expect(mac.step()).toBe("screen-recording: reopen");
    expect(mac.openSettings).toHaveBeenCalledOnce();
    mac.see();
    await pass(1_000);
    expect(mac.step()).toBe("accessibility: drag");
    expect(mac.openSettings.mock.calls).toEqual([["screen-recording"], ["accessibility"]]);

    mac.held.accessibility = "granted";
    await pass(700);
    mac.see({ sheets: [reopen] });
    await pass(1_250);
    expect(mac.finished).not.toHaveBeenCalled();
    mac.see();
    await pass(1_000);
    expect(mac.finished).toHaveBeenCalledOnce();
    expectEnded(mac);
  });

  it("doesn't take how much of the calendar to share for the question about reopening", async () => {
    const mac = harness();
    mac.held.calendars = "denied";
    await mac.guide.turnOn(["calendars"], plugin);
    await settle();
    const options = { x: 485, y: 296, width: 470, height: 211 };
    mac.see({ sheets: [options] });
    mac.held.calendars = "granted";
    await pass(700);
    await pass(10_000);
    expect(mac.step()).toBe("calendars: done");
    // The question follows once the person is done there.
    mac.see();
    await pass(400);
    expect(mac.finished).not.toHaveBeenCalled();
    mac.see({ sheets: [reopen] });
    await settle();
    expect(mac.step()).toBe("calendars: reopen");
    // Or the other way around.
    mac.see();
    await pass(400);
    mac.see({ sheets: [options] });
    await settle();
    expect(mac.step()).toBe("calendars: done");
    mac.see();
    await pass(1_000);
    expect(mac.finished).toHaveBeenCalledOnce();
    expectEnded(mac);
  });

  it("stands by itself when System Settings can't be followed, and still notices", async () => {
    const mac = harness();
    await mac.guide.turnOn(["accessibility"]);
    await settle();
    mac.watches[0]?.failed(new Error("osascript ended"));
    expect(mac.window.follow).toHaveBeenLastCalledWith(null, true);
    expect(mac.log).toHaveBeenCalledExactlyOnceWith("desktop.permission-guide.failed", {
      message: "osascript ended",
      stage: "watch",
    });
    mac.held.accessibility = "granted";
    await pass(700);
    expect(mac.step()).toBe("accessibility: done");
    await pass(1_250);
    // Nothing says System Settings is in front, so Opensteer doesn't step in front of anything.
    expect(mac.finished).not.toHaveBeenCalled();
    expectEnded(mac);
  });

  it("comes back to Opensteer only from System Settings, not from another app", async () => {
    const mac = harness();
    await mac.guide.turnOn(["accessibility"]);
    await settle();
    mac.see({ away: true });
    mac.held.accessibility = "granted";
    await pass(3_000 + 1_250);
    expect(mac.finished).not.toHaveBeenCalled();
    expectEnded(mac);
  });

  it("ends and says why in the log when its window can't be drawn", async () => {
    const mac = harness();
    mac.window.open.mockRejectedValueOnce(new Error("The guide could not load."));
    await mac.guide.turnOn(["accessibility"]);
    await settle();
    expect(mac.log).toHaveBeenCalledExactlyOnceWith("desktop.permission-guide.failed", {
      message: "The guide could not load.",
      stage: "run",
    });
    expectEnded(mac);
  });

  it("hands over the app its step is about", async () => {
    const mac = harness();
    expect(mac.guide.dragItem()).toBeNull();
    await mac.guide.turnOn(["accessibility"]);
    await settle();
    expect(mac.guide.dragItem()).toEqual({
      file: "/Apps/accessibility.app",
      name: "App for accessibility",
    });
    mac.guide.close();
  });

  describe("on macOS 27.3", () => {
    const opened = async (permission: MacPermission, holder: PermissionHolder = null) => {
      const mac = harness({ asksHowMuch: true });
      await mac.guide.turnOn([permission], holder);
      await settle();
      mac.see();
      return mac;
    };

    it("says what each of macOS's sheets takes, and goes back once they are gone", async () => {
      const mac = await opened("accessibility");
      expect(mac.step()).toBe("accessibility: add");
      mac.see({ sheets: [howMuch] });
      expect(mac.step()).toBe("accessibility: allow");
      // Between two of them there is a moment with none.
      mac.see();
      await pass(600);
      expect(mac.step()).toBe("accessibility: allow");
      mac.see({ sheets: [whatItMeans, { x: 500, y: 200, width: 260, height: 300 }] });
      await pass(2_000);
      expect(mac.step()).toBe("accessibility: confirm");
      mac.see();
      await pass(1_000);
      expect(mac.step()).toBe("accessibility: add");
      mac.guide.close();
    });

    it("has the app dropped in the window + opens, wherever it is kept", async () => {
      const mac = await opened("full-disk-access", plugin);
      await pass(600);
      expect(mac.step()).toBe("full-disk-access: open");
      expect(mac.window.follow).toHaveBeenLastCalledWith(inFront, false);
      mac.see({ picker });
      expect(mac.step()).toBe("full-disk-access: choose");
      expect(mac.window.follow).toHaveBeenLastCalledWith({ ...inFront, picker }, true);
      expect(mac.guide.dragItem()?.file).toBe(`/Apps/${plugin}.app`);
      mac.see();
      mac.see({ sheets: [howMuch] });
      expect(mac.step()).toBe("full-disk-access: allow");
      mac.guide.close();
    });

    it("stays done when a sheet comes or goes as the permission is noticed", async () => {
      const mac = await opened("full-disk-access");
      await pass(600);
      mac.see({ sheets: [whatItMeans] });
      mac.see();
      mac.held["full-disk-access"] = "granted";
      await pass(700);
      expect(mac.step()).toBe("full-disk-access: done");
      mac.see({ sheets: [whatItMeans] });
      mac.see();
      await pass(1_200);
      expect(mac.step()).toBe("full-disk-access: done");
      await pass(50);
      expectEnded(mac);
    });

    it("leaves Screen Recording's page to macOS's own question while that is up", async () => {
      const mac = harness({ asksHowMuch: true });
      await mac.guide.turnOn(["screen-recording"]);
      await settle();
      expect(mac.request).toHaveBeenCalledExactlyOnceWith("screen-recording", null);
      mac.see({ asking: true, open: false, window: null });
      // However long the person takes to read it.
      await pass(60_000);
      expect(mac.guide.current()).toBeNull();
      mac.see();
      await settle();
      expect(mac.step()).toBe("screen-recording: switch");
      expect(mac.openSettings).not.toHaveBeenCalled();
      mac.guide.close();
    });

    it("ends when the person refuses there", async () => {
      const mac = harness({ asksHowMuch: true });
      await mac.guide.turnOn(["screen-recording", "accessibility"]);
      await settle();
      mac.see({ asking: true, open: false, window: null });
      await settle();
      mac.see({ open: false, window: null });
      await pass(2_000);
      expect(mac.openSettings).not.toHaveBeenCalled();
      expect(mac.window.open).not.toHaveBeenCalled();
      expectEnded(mac);
    });

    it("opens the page itself when macOS's question can no longer be followed", async () => {
      const mac = harness({ asksHowMuch: true });
      await mac.guide.turnOn(["screen-recording"]);
      await settle();
      mac.see({ asking: true, open: false, window: null });
      await settle();
      mac.watches[0]?.failed(new Error("osascript ended"));
      await settle();
      expect(mac.openSettings).toHaveBeenCalledExactlyOnceWith("screen-recording");
      expect(mac.step()).toBe("screen-recording: switch");
      mac.guide.close();
      expectEnded(mac);
    });
  });
});
