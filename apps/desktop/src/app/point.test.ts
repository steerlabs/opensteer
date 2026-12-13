import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dialog, systemPreferences } from "electron";
import { createId } from "@opensteer/core";
import {
  desktopHomeUiOrigin,
  type DesktopPointEvent,
  type DesktopPointState,
} from "@opensteer/protocol/desktop";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  ComputerUseBridgeMethodSchema,
  ComputerUseHelperRequestSchema,
  computerUseHelperResults,
} from "@opensteer/protocol";
import {
  DesktopPoint,
  DesktopPointSettings,
  fitPointBounds,
  pointBounds,
  pointMenu,
  syncPointMenu,
} from "./point.js";

vi.mock("electron", () => ({
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
  systemPreferences: { getAnimationSettings: vi.fn(() => ({ prefersReducedMotion: false })) },
  screen: {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 800, height: 600 } }),
    getCursorScreenPoint: () => ({ x: 130, y: 30 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 800, height: 600 } }),
  },
}));

const image = { jpeg: "/9j/2Q==", label: "Notes" };
const selection = { selectedText: "Highlighted text", label: "Notes", trimmed: true };
const enabledState: DesktopPointState = {
  available: true,
  enabled: true,
  shortcut: "Alt+Space",
  activeShortcut: "Alt+Space",
  conflict: false,
};
function fixture(custom = false) {
  const deploymentId = createId("deployment");
  const origin = desktopHomeUiOrigin(deploymentId);
  const frame = { detached: false, send: vi.fn(), url: custom ? origin + "/" : "app://opensteer/" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  }) as unknown as Electron.WebContents;
  const pickPoint = vi.fn(
    async (): Promise<NonNullable<DesktopPointEvent["crop"]> | undefined> => image,
  );
  const permissions = vi.fn(
    async () => ({ screenRecording: "denied", accessibility: "denied" }) as const,
  );
  const requestPermissions = vi.fn();
  const openSettings = vi.fn();
  const state = vi.fn(() => enabledState);
  const home = vi.fn(() => deploymentId);
  const locked = vi.fn(() => false);
  const point = new DesktopPoint({
    computer: { pickPoint, permissions, requestPermissions },
    settings: { state },
    home,
    admits: (value) => value === origin,
    locked,
    openSettings,
    show: vi.fn(),
    prepare: vi.fn(),
    workspaceFocused: () => true,
  });
  const listen = () =>
    point.subscribe(sender, { deploymentId, generation: crypto.randomUUID(), action: "listen" });
  listen();
  return {
    deploymentId,
    frame,
    home,
    listen,
    locked,
    pickPoint,
    point,
    sender,
    permissions,
    requestPermissions,
    openSettings,
    state,
  };
}

it("allows a visible, unparameterized helper pick and excludes it from the Runner", () => {
  const request = { id: 1, method: "point.pick", params: {} };
  expect(ComputerUseHelperRequestSchema.safeParse(request).success).toBe(true);
  expect(ComputerUseHelperRequestSchema.safeParse({ ...request, params: { x: 1 } }).success).toBe(
    false,
  );
  expect(ComputerUseBridgeMethodSchema.safeParse("point.pick").success).toBe(false);
  const result = computerUseHelperResults["point.pick"];
  expect(result.safeParse({ crop: image }).success).toBe(true);
  expect(result.safeParse({}).success).toBe(true);
  expect(result.parse({ crop: selection }).crop).toEqual(selection);
  expect(
    result.safeParse({ crop: { label: "Notes", selectedText: "x".repeat(8000) } }).success,
  ).toBe(true);
  for (const crop of [
    { ...image, text: "hidden" },
    { ...selection, text: "hidden" },
    { ...image, selectedText: "visible" },
    { ...image, trimmed: false },
    { ...selection, selectedText: " " },
    { ...selection, selectedText: "x".repeat(8001) },
    { label: "Notes" },
  ])
    expect(result.safeParse({ crop }).success).toBe(false);
});

it("allows one blank panel, bound to the initiating document", async () => {
  const { frame, sender, point } = fixture();
  await point.pick();
  const event = frame.send.mock.calls.at(-1)![1];
  expect(event).toMatchObject({ inWorkspace: true, crop: image });
  const details = {
    url: "about:blank",
    frameName: event.panel,
    features: "",
  } as Electron.HandlerDetails;
  expect(point.openPanel(sender, { ...details, url: "https://other.invalid" })).toBeUndefined();
  expect(point.openPanel(sender, { ...details, features: "nodeIntegration=1" })).toBeUndefined();
  expect(point.openPanel(sender, details)?.action).toBe("allow");
  expect(point.openPanel(sender, details)).toBeUndefined();
  point.clear();
  expect(sender.listenerCount("did-create-window")).toBe(0);
});

it("revokes an outstanding panel permit when its workspace document ends", async () => {
  const { frame, sender, point } = fixture();
  await point.pick();
  const name = frame.send.mock.calls.at(-1)![1].panel;
  point.documentEnded(sender);
  const details = { url: "about:blank", frameName: name, features: "" } as Electron.HandlerDetails;
  expect(point.openPanel(sender, details)).toBeUndefined();
});

it("asks before each custom Home delivery and never grants a popup there", async () => {
  const { frame, point } = fixture(true);
  const ask = vi.mocked(dialog.showMessageBox);
  ask.mockClear();
  ask.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  await point.pick();
  expect(frame.send).not.toHaveBeenCalled();
  ask.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
  await point.pick();
  expect(ask).toHaveBeenCalledTimes(2);
  expect(frame.send).toHaveBeenCalledOnce();
  const event = frame.send.mock.calls[0]![1];
  expect(event.crop).toEqual(image);
  expect(event.panel).toBeUndefined();
});

it("ignores overlapping invocations and never calls the picker on a locked Mac", async () => {
  const { locked, point, pickPoint } = fixture();
  locked.mockReturnValue(true);
  await point.pick();
  expect(pickPoint).not.toHaveBeenCalled();
  locked.mockReturnValue(false);
  await Promise.all([point.pick(), point.pick()]);
  expect(pickPoint).toHaveBeenCalledOnce();
});

it.each(["lock", "home", "navigation", "login"] as const)(
  "drops in-flight crops on %s changes",
  async (change) => {
    const { frame, pickPoint, point, locked, home, listen } = fixture();
    pickPoint.mockImplementation(async () => {
      if (change === "lock") locked.mockReturnValue(true);
      if (change === "home") home.mockReturnValue(createId("deployment"));
      if (change === "navigation") frame.detached = true;
      if (change === "login") listen();
      return image;
    });
    await point.pick();
    expect(pickPoint).toHaveBeenCalledOnce();
    expect(frame.send.mock.calls.some(([, event]) => event.crop)).toBe(false);
  },
);

it("keeps the panel in the work area of a display to the left", () => {
  expect(pointBounds({ x: -800, y: 22, width: 800, height: 660 }, { x: -40, y: 644 })).toEqual({
    x: -448,
    y: 470,
    width: 440,
    height: 156,
  });
});

it("asks specifically about highlighted text before sharing it with a custom Home", async () => {
  const { frame, pickPoint, point } = fixture(true);
  pickPoint.mockResolvedValue(selection);
  const ask = vi.mocked(dialog.showMessageBox);
  ask.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  await point.pick();
  expect(ask).toHaveBeenLastCalledWith(
    expect.objectContaining({
      message: "Share this selected text with your Home’s custom interface?",
      detail: "This interface can read the selected text as soon as you share it.",
    }),
  );
  expect(frame.send).not.toHaveBeenCalled();
  ask.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
  await point.pick();
  expect(frame.send.mock.calls[0]![1]).toMatchObject({ crop: selection });
});

it("skips disabled picks and calls the picker directly when enabled", async () => {
  const { point, permissions, pickPoint, state } = fixture();
  state.mockReturnValueOnce({ ...enabledState, enabled: false });
  await point.pick();
  expect(pickPoint).not.toHaveBeenCalled();
  await point.pick();
  expect(pickPoint).toHaveBeenCalledOnce();
  expect(permissions).not.toHaveBeenCalled();
});

it.each(["granted", "denied"])(
  "handles permission-required then Screen Recording %s",
  async (screenRecording) => {
    const { frame, point, permissions, requestPermissions, openSettings, pickPoint } = fixture();
    pickPoint.mockRejectedValueOnce({ code: "permission-required" });
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    requestPermissions.mockResolvedValue({ screenRecording });
    await point.pick();
    expect(permissions).not.toHaveBeenCalled();
    expect(requestPermissions).toHaveBeenCalledWith("screen-recording");
    const granted = screenRecording === "granted";
    expect(openSettings).toHaveBeenCalledTimes(granted ? 0 : 1);
    expect(pickPoint).toHaveBeenCalledTimes(granted ? 2 : 1);
    expect(frame.send).toHaveBeenCalledTimes(granted ? 1 : 0);
  },
);

it("checks older helper permissions only after unsupported and respects Cancel", async () => {
  const { point, permissions, requestPermissions, pickPoint } = fixture();
  pickPoint.mockRejectedValueOnce({ code: "unsupported" });
  vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  await point.pick();
  expect(pickPoint).toHaveBeenCalledBefore(permissions);
  expect(requestPermissions).not.toHaveBeenCalled();
});

it("grows upward from the initial bottom edge until it reaches the work area margin", () => {
  const area = { x: 0, y: 22, width: 800, height: 600 };
  const current = pointBounds(area, { x: 150, y: 240 });
  expect(current).toEqual({ x: 122, y: 258, width: 440, height: 156 });
  expect(fitPointBounds(current, area, 320)).toEqual({ x: 122, y: 94, width: 440, height: 320 });
  expect(fitPointBounds({ ...current, x: 800 }, area, 640)).toEqual({
    x: 352,
    y: 30,
    width: 440,
    height: 480,
  });
  expect(fitPointBounds({ ...current, x: -20 }, area, 40)).toEqual({
    x: 8,
    y: 318,
    width: 440,
    height: 96,
  });
  expect(fitPointBounds(current, { ...area, height: 300 }, 500).height).toBe(284);
});

async function panelFixture() {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { point, frame, sender, deploymentId, locked } = fixture();
  await point.pick();
  const { panel: frameName, generation } = frame.send.mock.calls[0]![1];
  const details = { url: "about:blank", frameName, features: "" } as Electron.HandlerDetails;
  const options = point.openPanel(sender, details)?.overrideBrowserWindowOptions;
  expect(options).toMatchObject({ show: false, backgroundColor: "#00000000", height: 156 });
  let bounds = { x: 102, y: 230, width: 440, height: 156 };
  const panel = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() }),
    setVisibleOnAllWorkspaces: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    getBounds: () => bounds,
    setBounds: vi.fn((next: Electron.Rectangle, _animate: boolean) => {
      bounds = next;
    }),
    isDestroyed: () => false,
    show: vi.fn(),
    focus: vi.fn(),
    hide: vi.fn(),
    destroy: vi.fn(),
  });
  sender.emit("did-create-window", panel);
  const fit = { deploymentId, generation, action: "fit", height: 256 } as const;
  return { panel, point, sender, locked, fit };
}

it("fits before revealing, ignores stale requests, and animates only large changes with motion enabled", async () => {
  const { panel, point, sender, locked, fit } = await panelFixture();
  point.subscribe(sender, { ...fit, generation: crypto.randomUUID() });
  point.subscribe(sender, { ...fit, deploymentId: createId("deployment") });
  point.subscribe(fixture().sender, fit);
  locked.mockReturnValueOnce(true);
  point.subscribe(sender, fit);
  expect(panel.setBounds).not.toHaveBeenCalled();
  expect(panel.show).not.toHaveBeenCalled();
  point.subscribe(sender, fit);
  expect(panel.setBounds).toHaveBeenCalledWith({ x: 102, y: 130, width: 440, height: 256 }, false);
  expect(panel.setBounds).toHaveBeenCalledBefore(panel.show);
  expect(panel.focus).toHaveBeenCalledOnce();
  point.subscribe(sender, { ...fit, height: 270 });
  expect(panel.setBounds).toHaveBeenLastCalledWith(expect.anything(), false);
  point.subscribe(sender, { ...fit, height: 350 });
  expect(panel.setBounds).toHaveBeenLastCalledWith(expect.anything(), true);
  vi.mocked(systemPreferences.getAnimationSettings).mockReturnValueOnce({
    ...systemPreferences.getAnimationSettings(),
    prefersReducedMotion: true,
  });
  point.subscribe(sender, fit);
  expect(panel.setBounds).toHaveBeenLastCalledWith(expect.anything(), false);
  vi.advanceTimersByTime(150);
  expect(panel.show).toHaveBeenCalledOnce();
  await point.pick();
  expect(panel.show).toHaveBeenCalledTimes(2);
});

it.each(["wait", "clear", "close", "lock"])(
  "handles the first-fit fallback on %s",
  async (mode) => {
    const { panel, point, locked } = await panelFixture();
    vi.advanceTimersByTime(149);
    expect(panel.show).not.toHaveBeenCalled();
    if (mode === "clear") point.clear();
    if (mode === "close") panel.emit("closed");
    if (mode === "lock") locked.mockReturnValue(true);
    vi.advanceTimersByTime(1);
    expect(panel.show).toHaveBeenCalledTimes(mode === "wait" ? 1 : 0);
  },
);

function settingsFixture(legacy?: string) {
  const directory = mkdtempSync(path.join(tmpdir(), "point-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "point-settings.json");
  if (legacy !== undefined) writeFileSync(path.join(directory, "point-shortcut"), legacy);
  const registrar = { register: vi.fn(() => true), unregister: vi.fn() };
  const clear = vi.fn();
  const pick = vi.fn();
  const shutdown = new AbortController();
  const create = () =>
    new DesktopPointSettings({
      available: true,
      filePath,
      shortcutRegistrar: registrar,
      signal: shutdown.signal,
      pick,
      clear,
    });
  return { settings: create(), create, filePath, registrar, shutdown, clear, pick };
}

it.each(["Alt+Space", "Control+Alt+P", ""] as const)(
  "migrates legacy shortcut %j once",
  (legacy) => {
    const { settings, filePath, create } = settingsFixture(legacy);
    const saved = { enabled: !!legacy, shortcut: legacy || "Alt+Space" };
    expect(settings.state()).toMatchObject({ ...saved, activeShortcut: legacy });
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual(saved);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    settings.setEnabled(!saved.enabled);
    expect(create().state().enabled).toBe(!saved.enabled);
  },
);

it("persists no shortcut separately from disabling the picker", () => {
  const { settings, create, registrar, clear } = settingsFixture();
  settings.setShortcut("");
  expect(registrar.unregister).toHaveBeenCalledWith("Alt+Space");
  expect(create().state()).toEqual({ ...enabledState, shortcut: "", activeShortcut: "" });
  expect(clear).not.toHaveBeenCalled();
});

it("keeps the working shortcut through conflicts, then releases it on disable and shutdown", () => {
  const { settings, registrar, clear, shutdown } = settingsFixture();
  expect(settings.state()).toEqual(enabledState);
  const listener = vi.fn();
  const unsubscribe = settings.subscribe(listener);
  registrar.register.mockReturnValueOnce(false);
  const conflict = settings.setShortcut("Control+Alt+P");
  expect(conflict).toEqual({ ...enabledState, shortcut: "Control+Alt+P", conflict: true });
  expect(listener).toHaveBeenCalledWith(conflict);
  expect(registrar.unregister).not.toHaveBeenCalled();
  expect(settings.setEnabled(false)).toMatchObject({
    enabled: false,
    activeShortcut: "",
    conflict: false,
  });
  expect(clear).toHaveBeenCalledOnce();
  expect(registrar.unregister).toHaveBeenCalledWith("Alt+Space");
  registrar.register.mockReturnValueOnce(false);
  expect(settings.setEnabled(true)).toMatchObject({ activeShortcut: "", conflict: true });
  expect(settings.setShortcut("")).toMatchObject({
    enabled: true,
    activeShortcut: "",
    conflict: false,
  });
  expect(settings.setShortcut("Control+Alt+P").activeShortcut).toBe("Control+Alt+P");
  unsubscribe();
  listener.mockClear();
  settings.setShortcut("Alt+Space");
  expect(registrar.unregister).toHaveBeenCalledWith("Control+Alt+P");
  expect(listener).not.toHaveBeenCalled();
  shutdown.abort();
  expect(registrar.unregister).toHaveBeenLastCalledWith("Alt+Space");
  expect(settings.state().activeShortcut).toBe("");
});

it("keeps the File picker and shortcut radios synchronized with Settings", () => {
  const { settings, pick } = settingsFixture();
  const [command, shortcuts] = pointMenu(settings);
  const radios = shortcuts!.submenu as Electron.MenuItemConstructorOptions[];
  const menu = {
    getMenuItemById: (id: string) => [command, ...radios].find((item) => item?.id === id),
  } as unknown as Electron.Menu;
  settings.subscribe((state) => syncPointMenu(menu, state));
  settings.setEnabled(false);
  expect(command!.enabled).toBe(false);
  expect(menu.getMenuItemById("point-")?.checked).toBe(true);
  radios[1]!.click!({ menu } as Electron.MenuItem, undefined, {} as KeyboardEvent);
  expect(settings.state()).toMatchObject({ enabled: true, activeShortcut: "Control+Alt+P" });
  expect(command!.enabled).toBe(true);
  command!.click!({ menu } as Electron.MenuItem, undefined, {} as KeyboardEvent);
  expect(pick).toHaveBeenCalledOnce();
  settings.setShortcut("Alt+Space");
  expect(menu.getMenuItemById("point-Alt+Space")?.checked).toBe(true);
});
