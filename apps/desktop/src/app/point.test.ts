import { EventEmitter } from "node:events";
import { dialog } from "electron";
import { createId } from "@opensteer/core";
import { desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
import { expect, it, vi } from "vitest";
import {
  ComputerUseBridgeMethodSchema,
  ComputerUseHelperRequestSchema,
  computerUseHelperResults,
} from "@opensteer/protocol";
import { DesktopPoint, pointBounds } from "./point.js";

vi.mock("electron", () => ({
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
  screen: {
    getCursorScreenPoint: () => ({ x: 130, y: 30 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 800, height: 600 } }),
  },
}));

const image = { jpeg: "/9j/2Q==", label: "Notes" };
function fixture(custom = false) {
  const deploymentId = createId("deployment");
  const origin = desktopHomeUiOrigin(deploymentId);
  const frame = { detached: false, send: vi.fn(), url: custom ? origin + "/" : "app://opensteer/" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  }) as unknown as Electron.WebContents;
  const pickPoint = vi.fn(async () => image);
  const home = vi.fn(() => deploymentId);
  const locked = vi.fn(() => false);
  const point = new DesktopPoint({
    computer: {
      pickPoint,
      permissions: async () => ({ screenRecording: "granted", accessibility: "denied" }),
      requestPermissions: vi.fn(),
    },
    home,
    admits: (value) => value === origin,
    locked,
    openSettings: vi.fn(),
    show: vi.fn(),
    prepare: vi.fn(),
    workspaceFocused: () => true,
  });
  const listen = () =>
    point.subscribe(sender, { deploymentId, generation: crypto.randomUUID(), action: "listen" });
  listen();
  return { frame, home, listen, locked, pickPoint, point, sender };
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
  expect(result.safeParse({ crop: { ...image, text: "hidden" } }).success).toBe(false);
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
    x: -460,
    y: 332,
    width: 460,
    height: 300,
  });
});
