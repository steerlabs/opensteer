import { EventEmitter } from "node:events";
import { createId } from "@opensteer/core";
import { desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import { DesktopNotificationPresenter } from "../../app/desktop-notifications.js";
import type { DesktopBridgeContext } from "../context.js";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";
import { handleSetBadgeCount, handleShowNotification } from "./notifications.js";

const appMock = vi.hoisted(() => ({ setBadgeCount: vi.fn() }));
vi.mock("electron", () => ({
  app: appMock,
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
  Notification: { isSupported: () => true },
}));

describe("notifications bridge methods", () => {
  it("never delivers another Home's notification click into a Home's custom UI and routes it through activate", () => {
    const homeA = createId("deployment");
    const homeB = createId("deployment");
    const originA = desktopHomeUiOrigin(homeA);
    const originB = desktopHomeUiOrigin(homeB);
    let admitted: string | null = null;
    const activate = vi.fn();
    const presenter = new DesktopNotificationPresenter({ onActivate: () => undefined });
    let onClick: (() => void) | undefined;
    vi.spyOn(presenter, "show").mockImplementation((_target, options) => {
      onClick = options?.onClick;
      return "shown";
    });
    const context = {
      options: {
        bridgeToken: "b".repeat(43),
        homeUi: {
          admits: (origin: string) => origin === admitted,
          booted: vi.fn(),
        },
        notifications: {
          openSettings: async () => undefined,
          presenter,
          activate,
        },
      },
      homeTierCalls: new WeakSet<IpcMainInvokeEvent>(),
    } as unknown as DesktopBridgeContext;

    const show = handleShowNotification(context);
    const frame = { url: "app://opensteer/" };
    const sender = Object.assign(new EventEmitter(), {
      id: 21,
      mainFrame: frame,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const targetB = {
      deploymentId: homeB,
      notificationId: createId("notification"),
      threadId: createId("thread"),
      messageId: null,
      requestId: null,
      title: "Home B approval",
      body: "Approve on Home B",
    };

    show({ sender, senderFrame: frame } as unknown as IpcMainInvokeEvent, {
      bridgeToken: "b".repeat(43),
      input: targetB,
    });

    // Window navigates to Home A's custom UI before the notification is clicked.
    admitted = originA;
    frame.url = `${originA}/`;
    onClick?.();
    expect(sender.send).not.toHaveBeenCalled();
    expect(activate).toHaveBeenCalledExactlyOnceWith(targetB);

    // Clicking while on Home B's admitted UI delivers directly.
    activate.mockClear();
    admitted = originB;
    frame.url = `${originB}/`;
    onClick?.();
    expect(sender.send).toHaveBeenCalledExactlyOnceWith(
      desktopBridgeChannels.notificationActivated,
      targetB,
    );
    expect(activate).not.toHaveBeenCalled();
  });

  it("binds setBadgeCount to the caller's Home for Home UI senders and refuses other Homes", () => {
    const homeA = createId("deployment");
    const homeB = createId("deployment");
    const originA = desktopHomeUiOrigin(homeA);
    const badgeCount = vi.fn();
    const context = {
      options: {
        bridgeToken: "b".repeat(43),
        homeUi: {
          admits: (origin: string) => origin === originA,
          booted: vi.fn(),
        },
        notifications: {
          openSettings: async () => undefined,
          badgeCount,
        },
      },
      homeTierCalls: new WeakSet<IpcMainInvokeEvent>(),
    } as unknown as DesktopBridgeContext;

    const handler = handleSetBadgeCount(context);
    const frame = { url: `${originA}/` };
    const sender = { id: 22, mainFrame: frame, isDestroyed: () => false };
    const makeEvent = () => {
      const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
      context.homeTierCalls.add(event);
      return event;
    };

    handler(makeEvent(), { bridgeToken: "b".repeat(43), input: { count: 3 } });
    expect(badgeCount).toHaveBeenCalledExactlyOnceWith(3, homeA);
    expect(() =>
      handler(makeEvent(), {
        bridgeToken: "b".repeat(43),
        input: { count: 4, deploymentId: homeB },
      }),
    ).toThrow(/only its own Home/u);
  });
});
