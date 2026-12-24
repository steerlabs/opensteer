import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { macPermissionKeys } from "@opensteer/core";
import type { Rectangle, Size } from "electron";
import { describe, expect, it, vi } from "vitest";
import {
  dropTarget,
  guidePosition,
  macAsksHowMuch,
  macPermissionSettingsUrl,
  onSystemSettingsShown,
  settingsQuestion,
  watchSystemSettings,
  type SystemSettingsView,
} from "./system-settings.js";

const settings = { x: 300, y: 100, width: 715, height: 620 };
const laptop = { x: 0, y: 33, width: 1_512, height: 886 };
const guide = { width: 276, height: 328 };
/** As macOS opens it, over System Settings and past both its sides. */
const picker = { x: 217, y: 128, width: 880, height: 448 };

describe("macPermissionSettingsUrl", () => {
  it("opens each permission's own page, and one page for both kinds of Full Disk Access", () => {
    expect(
      Object.fromEntries(
        macPermissionKeys.map((key) => [key, macPermissionSettingsUrl(key).split("?")]),
      ),
    ).toEqual(
      Object.fromEntries(
        (
          [
            ["screen-recording", "Privacy_ScreenCapture"],
            ["accessibility", "Privacy_Accessibility"],
            ["full-disk-access", "Privacy_AllFiles"],
            ["contacts", "Privacy_Contacts"],
            ["calendars", "Privacy_Calendars"],
            ["reminders", "Privacy_Reminders"],
            ["automation", "Privacy_Automation"],
          ] as const
        ).map(([key, page]) => [
          key,
          ["x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension", page],
        ]),
      ),
    );
  });
});

describe("onSystemSettingsShown", () => {
  it("hears System Settings come to the front, and no other app", () => {
    const shown = vi.fn();
    const subscribe = vi.fn((_event: string | null, _listener: unknown) => 1);
    onSystemSettingsShown({ subscribeWorkspaceNotification: subscribe }, shown);
    const [event, listener] = subscribe.mock.calls[0]!;
    expect(event).toBe("NSWorkspaceDidActivateApplicationNotification");
    const activate = (info?: Record<string, unknown>) =>
      (listener as (event: string, info?: Record<string, unknown>) => void)(event!, info);
    const app = (bundleId: string) => ({
      NSWorkspaceApplicationKey: `<NSRunningApplication: 0x11400e91950 (${bundleId} - 412) LSASN:{hi=0x0;lo=0x56056}>`,
    });
    activate(app("com.opensteer.opensteer"));
    activate(app("com.apple.systempreferences.other"));
    activate({});
    activate();
    expect(shown).not.toHaveBeenCalled();
    activate(app("com.apple.systempreferences"));
    expect(shown).toHaveBeenCalledOnce();
  });
});

describe("macAsksHowMuch", () => {
  it.each([
    ["15.7", false],
    ["26.6.2", false],
    ["27", false],
    ["27.0", false],
    ["27.2.1", false],
    ["27.3", true],
    ["27.10", true],
    ["28.0", true],
  ])("macOS %s: %s", (version, asks) => {
    expect(macAsksHowMuch(version)).toBe(asks);
  });
});

/** The process that prints where System Settings is, as this app reads it. */
function tracker() {
  const child = Object.assign(new EventEmitter(), {
    kill: vi.fn(() => true),
    stdout: new PassThrough(),
  });
  const views: SystemSettingsView[] = [];
  const failed = vi.fn<(error: Error) => void>();
  const watch = watchSystemSettings(
    { changed: (view) => views.push(view), failed },
    ((..._arguments: unknown[]) => child) as unknown as typeof spawn,
  );
  return {
    child,
    failed,
    look: (look: object) =>
      child.stdout.write(
        `${JSON.stringify({ open: true, frames: [], away: false, asking: false, picker: null, ...look })}\n`,
      ),
    print: (text: string) => child.stdout.write(text),
    views,
    watch,
  };
}

describe("watchSystemSettings", () => {
  it("takes the window behind as System Settings and the rest as its sheets, outermost last", () => {
    const { look, views } = tracker();
    const password = { x: 520, y: 220, width: 260, height: 300 };
    const question = { x: 390, y: 160, width: 540, height: 420 };
    look({ frames: [password, question, settings] });
    // Wider than System Settings, and still over it.
    look({ frames: [{ ...settings, width: 880 }, settings], picker });
    expect(views).toEqual([
      {
        asking: false,
        away: false,
        open: true,
        picker: null,
        sheets: [question, password],
        window: settings,
      },
      {
        asking: false,
        away: false,
        open: true,
        picker,
        sheets: [{ ...settings, width: 880 }],
        window: settings,
      },
    ]);
    // Fractional CoreGraphics coordinates are rounded to integer screen coordinates for Electron.
    look({ frames: [{ x: 300.5, y: 100.4, width: 715.6, height: 620.2 }] });
    expect(views.at(-1)?.window).toEqual({ x: 301, y: 100, width: 716, height: 620 });
  });

  it("has no window while System Settings shows none, or only something too small to be it", () => {
    const { look, views } = tracker();
    look({ frames: [] });
    look({ frames: [{ x: 10, y: 10, width: 260, height: 140 }] });
    look({ open: false });
    expect(views.map(({ open, sheets, window }) => ({ open, sheets, window }))).toEqual([
      { open: true, sheets: [], window: null },
      { open: true, sheets: [], window: null },
      { open: false, sheets: [], window: null },
    ]);
  });

  it("reads a line that comes in pieces, and several that come together", () => {
    const { print, views } = tracker();
    const line = (x: number) =>
      JSON.stringify({
        open: true,
        frames: [{ ...settings, x }],
        away: false,
        asking: false,
        picker: null,
      });
    print(line(1).slice(0, 30));
    expect(views).toEqual([]);
    print(`${line(1).slice(30)}\n${line(2)}\n${line(3)}\n`);
    expect(views.map(({ window }) => window?.x)).toEqual([1, 2, 3]);
  });

  it("passes over what it can't read and goes on with the next line", () => {
    const { failed, look, print, views } = tracker();
    print("execution error: (-1728)\n\n{}\n");
    print('{"open":true,"frames":[{"x":"left"}],"away":false,"asking":false,"picker":null}\n');
    look({ away: true });
    expect(views).toEqual([
      { asking: false, away: true, open: true, picker: null, sheets: [], window: null },
    ]);
    expect(failed).not.toHaveBeenCalled();
  });

  it("says once that it can't follow when macOS would not run it or it ended", () => {
    const ended = tracker();
    ended.child.emit("exit", 1);
    ended.look({});
    expect(ended.failed.mock.calls.map(([error]) => error.message)).toEqual([
      "Following System Settings ended with 1.",
    ]);
    expect(ended.views).toEqual([]);

    const refused = tracker();
    refused.child.emit("error", new Error("spawn EACCES"));
    refused.child.emit("exit", null);
    expect(refused.failed.mock.calls.map(([error]) => error.message)).toEqual(["spawn EACCES"]);
  });

  it("ends its process when stopped, and says nothing more", () => {
    const { child, failed, look, views, watch } = tracker();
    watch.stop();
    expect(child.kill).toHaveBeenCalledOnce();
    look({});
    child.emit("exit", null);
    expect(views).toEqual([]);
    expect(failed).not.toHaveBeenCalled();
  });
});

describe("settingsQuestion", () => {
  // As macOS 27.3 draws them.
  const [accessibility, fullDiskAccess] = [338, 321].map((height) => ({ width: 540, height }));
  const warning = { width: 540, height: 622 };
  const password = { width: 260, height: 401 };
  it("tells what macOS 27.3 waits for by what it has open, whatever is over it", () => {
    const asks = (...sheets: { width: number; height: number }[]) =>
      settingsQuestion({ picker: null, sheets });
    expect(asks()).toBeNull();
    expect(asks(password)).toBeNull();
    expect(asks(accessibility!)).toBe("allow");
    expect(asks(fullDiskAccess!)).toBe("allow");
    expect(asks(warning, password)).toBe("confirm");
    expect(settingsQuestion({ picker, sheets: [] })).toBe("choose");
  });
});

describe("guidePosition", () => {
  const beside = (window: Rectangle, size: Size, workArea: Rectangle) =>
    guidePosition({ picker: null, window }, size, workArea);

  it("stands right of System Settings, or left of it when there is no room", () => {
    expect(beside(settings, guide, laptop)).toEqual({ x: 1_015, y: 128 });
    expect(beside({ ...settings, x: 700 }, guide, laptop)).toEqual({ x: 424, y: 128 });
  });

  it("goes over System Settings' lower right when neither side has room", () => {
    const wide = { x: 100, y: 60, width: 1_300, height: 700 };
    expect(beside(wide, guide, laptop)).toEqual({ x: 1_124, y: 432 });
  });

  it("stays whole on the display System Settings is on, second displays included", () => {
    const left = { x: -1_920, y: -200, width: 1_920, height: 1_080 };
    // Room to the right would be on the laptop's own display, so it goes left.
    expect(beside({ ...settings, x: -800, y: 0 }, guide, left)).toEqual({
      x: -1_076,
      y: 28,
    });
    // System Settings dragged mostly below the edge leaves the guide above it.
    expect(beside({ ...settings, y: 850 }, guide, laptop)).toEqual({ x: 1_015, y: 591 });
  });

  it("stands clear of the window to pick an app in, and of its buttons when it can't", () => {
    expect(guidePosition({ picker, window: settings }, guide, laptop)).toEqual({
      x: 1_097,
      y: 128,
    });
    const small = { x: 0, y: 25, width: 1_280, height: 700 };
    expect(guidePosition({ picker, window: settings }, guide, small)).toEqual({ x: 821, y: 128 });
  });
});

describe("dropTarget", () => {
  it("points at the top of the first list beside the sidebar, however tall the window", () => {
    const list = (window: Partial<Rectangle>) =>
      dropTarget({ picker: null, window: { ...settings, ...window } });
    expect(list({})).toEqual({ x: 770, y: 220 });
    expect(list({ height: 1_200 })).toEqual({ x: 770, y: 220 });
    expect(list({ x: -1_500, y: -150 })).toEqual({ x: -1_030, y: -30 });
  });

  it("points into the window to pick an app in while that is open", () => {
    expect(dropTarget({ picker, window: settings })).toEqual({ x: 657, y: 352 });
  });
});
