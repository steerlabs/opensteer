import { spawn as spawnChild } from "node:child_process";
import type { MacPermission } from "@opensteer/core";
import type { Rectangle, Size, SystemPreferences } from "electron";
import { z } from "zod";

/**
 * Each permission's page, named as macOS names it. They are main-process constants because a
 * renderer that could name an `x-apple.systempreferences:` target would hold a general way to
 * launch system panes.
 */
const settingsPages: Readonly<Record<MacPermission, string>> = {
  accessibility: "Privacy_Accessibility",
  automation: "Privacy_Automation",
  calendars: "Privacy_Calendars",
  contacts: "Privacy_Contacts",
  "full-disk-access": "Privacy_AllFiles",
  reminders: "Privacy_Reminders",
  "screen-recording": "Privacy_ScreenCapture",
};

export function macPermissionSettingsUrl(permission: MacPermission): string {
  return `x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?${settingsPages[permission]}`;
}

/** Calls `shown` each time System Settings comes to the front, for as long as this app runs. */
export function onSystemSettingsShown(
  preferences: Pick<SystemPreferences, "subscribeWorkspaceNotification">,
  shown: () => void,
): void {
  preferences.subscribeWorkspaceNotification(
    "NSWorkspaceDidActivateApplicationNotification",
    (_event, userInfo) => {
      // As AppKit describes an app: `<NSRunningApplication: 0x… (its.bundle.id - its pid) …>`.
      const activated = String(userInfo?.NSWorkspaceApplicationKey ?? "");
      if (activated.includes("(com.apple.systempreferences - ")) shown();
    },
  );
}

/**
 * macOS 27.3 moved Accessibility and Full Disk Access behind System & App Protection Override: an
 * app is added with + rather than dropped into the list, and macOS asks how much to allow.
 */
export function macAsksHowMuch(systemVersion: string): boolean {
  const [major = 0, minor = 0] = systemVersion.split(".").map(Number);
  return major > 27 || (major === 27 && minor >= 3);
}

const FrameSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});

/** One line of what `watchScript` prints. */
const LookSchema = z.object({
  /** System Settings is open, on this Space or not. */
  open: z.boolean(),
  /** Its windows on screen, front to back. */
  frames: z.array(FrameSchema),
  /** Another app the person works in is in front. */
  away: z.boolean(),
  /** macOS's own "would like to record" question is on screen. */
  asking: z.boolean(),
  /** The window + opens to pick an app in, which floats over the rest. */
  picker: FrameSchema.nullable(),
});

export interface SystemSettingsView extends Omit<z.infer<typeof LookSchema>, "frames"> {
  /** Its window, when it is on screen. */
  readonly window: Rectangle | null;
  /** The sheets over that window, outermost last. */
  readonly sheets: readonly Rectangle[];
}

/**
 * Prints where System Settings is, as one JSON line each time that changes.
 *
 * Window frames and owners need no permission; titles would, so nothing here reads one. It is one
 * process for as long as the guide is open, looking four times a second and thirty while the window
 * moves, and it ends by itself if this app is gone.
 */
const watchScript = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
// Bound as an object so each list can be let go; as imported, every look would leave one behind.
ObjC.bindFunction("CGWindowListCopyWindowInfo", ["id", ["uint32", "uint32"]]);
ObjC.bindFunction("CFRelease", ["void", ["id"]]);
ObjC.bindFunction("getppid", ["int", []]);
function run(argv) {
  const own = Number(argv[0]);
  let previous = "";
  let shown = "";
  let movedAt = 0;
  while ($.getppid() === own) {
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.apple.systempreferences");
    const pid = apps.count > 0 ? apps.objectAtIndex(0).processIdentifier : null;
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    const view = { open: pid !== null, frames: [], away: false, asking: false, picker: null };
    if (!front.isNil())
      view.away =
        Number(front.activationPolicy) === 0 &&
        front.processIdentifier !== pid &&
        front.processIdentifier !== own;
    const list = $.CGWindowListCopyWindowInfo(
      $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,
      $.kCGNullWindowID
    );
    if (!list.isNil()) {
      const count = list.count;
      for (let i = 0; i < count; i++) {
        const entry = list.objectAtIndex(i);
        const rawOwner = entry.objectForKey("kCGWindowOwnerPID");
        const owner = rawOwner && !rawOwner.isNil() ? rawOwner.js : null;
        if (owner === pid) {
          const rawLayer = entry.objectForKey("kCGWindowLayer");
          const rawBounds = entry.objectForKey("kCGWindowBounds");
          if (!rawLayer || rawLayer.isNil() || !rawBounds || rawBounds.isNil()) continue;
          const layer = rawLayer.js;
          const b = ObjC.deepUnwrap(rawBounds);
          if (!b) continue;
          const frame = { x: b.X, y: b.Y, width: b.Width, height: b.Height };
          if (layer === 0 && b.Width >= 200 && b.Height >= 120) view.frames.push(frame);
          // NSModalPanelWindowLevel, which no menu is at.
          else if (layer === 8 && b.Width >= 400 && b.Height >= 250) view.picker = frame;
        } else {
          const rawName = entry.objectForKey("kCGWindowOwnerName");
          if (rawName && !rawName.isNil() && ObjC.unwrap(rawName) === "universalAccessAuthWarn")
            view.asking = true;
        }
      }
      $.CFRelease(list);
    }
    const line = JSON.stringify(view);
    if (line !== previous) {
      previous = line;
      $.NSFileHandle.fileHandleWithStandardOutput.writeData(
        $(line + "\\n").dataUsingEncoding($.NSUTF8StringEncoding)
      );
    }
    const now = Date.now();
    const at = JSON.stringify([view.frames, view.picker]);
    if (at !== shown) {
      shown = at;
      movedAt = now;
    }
    const until = now + (now - movedAt < 500 ? 33 : 250);
    // NSWorkspace hears of the front app through the run loop, which returns early when idle.
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSince1970(until / 1000));
    const left = (until - Date.now()) / 1000;
    if (left > 0) $.NSThread.sleepForTimeInterval(left);
  }
}`;

export interface SystemSettingsWatch {
  stop(): void;
}

export type WatchSystemSettings = (listener: {
  readonly changed: (view: SystemSettingsView) => void;
  /** macOS would not run it; the guide goes on without following the window. */
  readonly failed: (error: Error) => void;
}) => SystemSettingsWatch;

export function watchSystemSettings(
  { changed, failed }: Parameters<WatchSystemSettings>[0],
  spawn: typeof spawnChild = spawnChild,
): SystemSettingsWatch {
  const child = spawn(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", watchScript, String(process.pid)],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let stopped = false;
  let pending = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    for (let end = pending.indexOf("\n"); end !== -1 && !stopped; end = pending.indexOf("\n")) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      const look = LookSchema.safeParse(parsed(line));
      if (look.success) changed(viewOf(look.data));
    }
  });
  const ended = (error: Error) => {
    if (stopped) return;
    stopped = true;
    failed(error);
  };
  child.once("error", ended);
  child.once("exit", (code) =>
    ended(new Error(`Following System Settings ended with ${String(code)}.`)),
  );
  return {
    stop: () => {
      stopped = true;
      child.kill();
    },
  };
}

/** Rounds a CoreGraphics rect to integer screen coordinates for Electron's `setBounds`/`Screen`. */
function roundRect(rect: Rectangle): Rectangle {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/** Its window is the one behind, and everything over that is a sheet. */
function viewOf({ frames, picker, ...look }: z.infer<typeof LookSchema>): SystemSettingsView {
  const rounded = frames.map(roundRect);
  const roundedPicker = picker ? roundRect(picker) : null;
  const at = rounded.findLastIndex(({ width }) => width >= 600);
  const window = rounded[at];
  if (!window) return { ...look, picker: roundedPicker, window: null, sheets: [] };
  return { ...look, picker: roundedPicker, window, sheets: rounded.slice(0, at).reverse() };
}

function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/**
 * What System Settings waits for over its page, on macOS 27.3. Titles would need Screen Recording,
 * so the sheets' sizes say which is open: how much to allow is short, and what allowing it means is
 * tall. The narrower ones — the password, a list of apps — come on top of those.
 */
export function settingsQuestion({
  picker,
  sheets,
}: {
  readonly picker: Size | null;
  readonly sheets: readonly Size[];
}): "choose" | "allow" | "confirm" | null {
  if (picker) return "choose";
  const question = sheets.find(({ width }) => width >= 500 && width <= 600);
  if (!question) return null;
  return question.height < 450 ? "allow" : "confirm";
}

/** One of macOS's alerts is in front, which are narrower than any sheet of System Settings' own. */
export function settingsAlert({ sheets }: { readonly sheets: readonly Size[] }): boolean {
  return (sheets.at(-1)?.width ?? Infinity) <= 320;
}

/** System Settings and, while it is open, the window to pick an app in, which can reach past it. */
interface Standing {
  readonly picker: Rectangle | null;
  readonly window: Rectangle;
}

/**
 * Where the guide goes: right of System Settings, left of it when there is no room, and otherwise
 * over its right edge, near the bottom where no page keeps a control, or near the top of the window
 * to pick an app in, whose buttons are at its bottom. The guide's window carries the room its
 * shadow takes, which is also the space between the two.
 */
export function guidePosition(
  { picker, window }: Standing,
  guide: Size,
  workArea: Rectangle,
): { readonly x: number; readonly y: number } {
  const over = picker ?? window;
  const left = Math.min(window.x, over.x) - guide.width;
  const right = Math.max(window.x + window.width, over.x + over.width);
  const y = Math.min(window.y, over.y) + 28;
  const beside =
    right + guide.width <= workArea.x + workArea.width
      ? { x: right, y }
      : left >= workArea.x
        ? { x: left, y }
        : { x: right - guide.width, y: picker ? y : window.y + window.height - guide.height };
  return within(beside, guide, workArea);
}

/**
 * Where an app is dropped: the middle of the window to pick one in, or the top row of the list on a
 * privacy page, beside the sidebar. Screen Recording has a second list right below the first, for
 * apps that only hear the Mac.
 */
export function dropTarget({ picker, window }: Standing): {
  readonly x: number;
  readonly y: number;
} {
  if (picker)
    return {
      x: Math.round(picker.x + picker.width / 2),
      y: Math.round(picker.y + picker.height / 2),
    };
  const sidebar = 225;
  return {
    x: Math.round(window.x + sidebar + (window.width - sidebar) / 2),
    y: Math.round(window.y + 120),
  };
}

/** Kept whole on the display, wherever System Settings is dragged. */
export function within(
  at: { readonly x: number; readonly y: number },
  size: Size,
  workArea: Rectangle,
): { readonly x: number; readonly y: number } {
  return {
    x: Math.round(Math.max(workArea.x, Math.min(at.x, workArea.x + workArea.width - size.width))),
    y: Math.round(Math.max(workArea.y, Math.min(at.y, workArea.y + workArea.height - size.height))),
  };
}
