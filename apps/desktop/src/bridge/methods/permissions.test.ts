import type { DevicePermissionsMap } from "@opensteer/core";
import type { DesktopPermissionGuide } from "@opensteer/protocol/desktop";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { DesktopBridgeContext } from "../context.js";
import {
  handleDevicePermissions,
  handlePermissionGuide,
  handlePermissionGuideClose,
  handlePermissionGuideFit,
  handlePermissionGuideStartDrag,
  handleTurnOnPermissions,
} from "./permissions.js";

const envelope = { bridgeToken: "b".repeat(43) };
const shown: DesktopPermissionGuide = {
  app: { iconPng: null, name: "Opensteer Computer Use" },
  permission: "accessibility",
  permissions: [{ on: false, permission: "accessibility" }],
  step: "drag",
};

/** A page this app draws, or one it doesn't. */
function page(url: string) {
  const mainFrame = { url };
  const startDrag = vi.fn();
  return {
    event: {
      sender: { mainFrame, once: vi.fn(), startDrag },
      senderFrame: mainFrame,
    } as unknown as IpcMainInvokeEvent,
    startDrag,
  };
}

function harness() {
  const guidePage = page("app://opensteer/permission-guide");
  const guide = {
    close: vi.fn(),
    current: vi.fn(() => shown),
    dragIcon: vi.fn(async () => "icon"),
    dragItem: vi.fn((): { readonly file: string } | null => ({
      file: "/Apps/Opensteer Computer Use.app",
    })),
    fit: vi.fn(),
    shows: (contents: WebContents) => contents === guidePage.event.sender,
  };
  const permissions: DevicePermissionsMap = { accessibility: "denied" };
  const turnOn = vi.fn(async () => undefined);
  const context = {
    options: {
      bridgeToken: envelope.bridgeToken,
      permissions: { guide, read: async () => ({ permissions }), turnOn },
    },
    permissionGuideSenders: new Set(),
    permissionSenders: new Set(),
  } as unknown as DesktopBridgeContext;
  return { context, guide, guidePage, turnOn };
}

const guideMethods = [
  ["read", handlePermissionGuide, undefined],
  ["drag from", handlePermissionGuideStartDrag, undefined],
  ["close", handlePermissionGuideClose, undefined],
  ["size", handlePermissionGuideFit, { height: 300 }],
] as const;

describe("permissions on the desktop bridge", () => {
  it("turns permissions on for the app's own windows alone", async () => {
    const { context, turnOn } = harness();
    const input = { permissions: ["screen-recording", "accessibility"] };
    const { event } = page("app://opensteer/get-started");
    await handleTurnOnPermissions(context)(event, { ...envelope, input });
    expect(turnOn).toHaveBeenCalledExactlyOnceWith(input.permissions, undefined);

    const embedded = { ...event, senderFrame: { url: "app://opensteer/" } } as IpcMainInvokeEvent;
    for (const [from, token] of [
      [page("https://attacker.test/").event, envelope.bridgeToken],
      [embedded, envelope.bridgeToken],
      [event, "wrong"],
    ] as const) {
      const request = { bridgeToken: token, input };
      await expect(handleTurnOnPermissions(context)(from, request)).rejects.toThrow();
      await expect(handleDevicePermissions(context)(from, request)).rejects.toThrow();
    }
    expect(turnOn).toHaveBeenCalledOnce();
    // Nor does a page that was refused hear of later changes.
    expect(context.permissionSenders.size).toBe(0);
  });

  it.each([
    ["nothing", undefined],
    ["none", { permissions: [] }],
    ["one that does not exist", { permissions: ["camera"] }],
    ["a page of its own choosing", { permissions: ["accessibility"], url: "file:///" }],
  ])("refuses to turn on %s", async (_what, input) => {
    const { context, turnOn } = harness();
    const { event } = page("app://opensteer/");
    await expect(handleTurnOnPermissions(context)(event, { ...envelope, input })).rejects.toThrow();
    expect(turnOn).not.toHaveBeenCalled();
  });

  it("tells a page what this computer allows, and of every change after", async () => {
    const { context } = harness();
    const { event } = page("app://opensteer/settings");
    await expect(handleDevicePermissions(context)(event, envelope)).resolves.toEqual({
      permissions: { accessibility: "denied" },
    });
    expect([...context.permissionSenders]).toEqual([event.sender]);
  });

  it.each(guideMethods)("lets only the guide's own page %s it", async (_what, handler, input) => {
    const { context, guide } = harness();
    const { event, startDrag } = page("app://opensteer/workspaces");
    await expect(handler(context)(event, { ...envelope, input })).rejects.toThrow(
      "Only the permission guide",
    );
    for (const never of [guide.close, guide.current, guide.dragItem, guide.fit, startDrag])
      expect(never).not.toHaveBeenCalled();
    expect(context.permissionGuideSenders.size).toBe(0);
  });

  it("serves the guide's own page", async () => {
    const { context, guide, guidePage } = harness();
    const call = (handler: (typeof guideMethods)[number][1], input?: unknown) =>
      handler(context)(guidePage.event, { ...envelope, input });
    await expect(call(handlePermissionGuide)).resolves.toEqual(shown);
    expect([...context.permissionGuideSenders]).toEqual([guidePage.event.sender]);

    await call(handlePermissionGuideFit, { height: 300 });
    expect(guide.fit).toHaveBeenCalledExactlyOnceWith(300);
    for (const input of [undefined, { height: "300" }, { height: 5 }, { height: 10_000 }])
      await expect(call(handlePermissionGuideFit, input)).rejects.toThrow();
    expect(guide.fit).toHaveBeenCalledOnce();

    await call(handlePermissionGuideClose);
    expect(guide.close).toHaveBeenCalledOnce();
  });

  it("drags the file main names, whatever the page asks for, and nothing when there is none", async () => {
    const { context, guide, guidePage } = harness();
    const drag = () =>
      handlePermissionGuideStartDrag(context)(guidePage.event, {
        ...envelope,
        input: { file: "/etc/passwd" },
      });
    await drag();
    expect(guidePage.startDrag).toHaveBeenCalledExactlyOnceWith({
      file: "/Apps/Opensteer Computer Use.app",
      icon: "icon",
    });
    guide.dragItem.mockReturnValue(null);
    await drag();
    expect(guidePage.startDrag).toHaveBeenCalledOnce();
  });
});
