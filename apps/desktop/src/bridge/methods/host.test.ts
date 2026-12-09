import { EventEmitter } from "node:events";
import { createId } from "@opensteer/core";
import { desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { DesktopBridgeContext } from "../context.js";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";
import { handleOpenHostMediaPort } from "./host.js";

vi.mock("electron", () => ({
  MessageChannelMain: class {
    port1 = { close: vi.fn() };
    port2 = { close: vi.fn() };
  },
}));

describe("host bridge methods", () => {
  it("pins openHostMediaPort to the caller's Home for Home UI senders and refuses other Homes", async () => {
    const homeA = createId("deployment");
    const homeB = createId("deployment");
    const originA = desktopHomeUiOrigin(homeA);
    const openMediaPort = vi.fn(async () => undefined);
    const booted = vi.fn();
    const context = {
      options: {
        bridgeToken: "b".repeat(43),
        homeUi: {
          admits: (origin: string) => origin === originA,
          booted,
        },
        hostTransport: {
          openMediaPort,
          closeSocketsForOwner: vi.fn(),
        },
      },
      trackedHostSenders: new Set<number>(),
      homeTierCalls: new WeakSet<IpcMainInvokeEvent>(),
    } as unknown as DesktopBridgeContext;

    const handler = handleOpenHostMediaPort(context);
    const frame = { url: `${originA}/workspaces/1` };
    const sender = Object.assign(new EventEmitter(), {
      id: 11,
      mainFrame: frame,
      isDestroyed: () => false,
      postMessage: vi.fn(),
    });
    const makeEvent = () => {
      const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
      context.homeTierCalls.add(event);
      return event;
    };

    // Omitting expectedDeploymentId still pins the media port to Home A.
    const result = await handler(makeEvent(), {
      bridgeToken: "b".repeat(43),
      input: { requestId: "req-1" },
    });
    expect(result).toEqual({ ok: true });
    expect(openMediaPort).toHaveBeenCalledWith(
      11,
      { expectedDeploymentId: homeA },
      expect.anything(),
    );
    expect(sender.postMessage).toHaveBeenCalledWith(
      desktopBridgeChannels.hostMediaPort,
      { requestId: "req-1" },
      [expect.anything()],
    );
    expect(booted).toHaveBeenCalledWith(originA);

    // Naming Home B is refused before openMediaPort is called.
    openMediaPort.mockClear();
    await expect(
      handler(makeEvent(), {
        bridgeToken: "b".repeat(43),
        input: { requestId: "req-2", expectedDeploymentId: homeB },
      }),
    ).rejects.toThrow(/only its own Home/u);
    expect(openMediaPort).not.toHaveBeenCalled();

    // Stock UI may still omit expectedDeploymentId.
    const stockFrame = { url: "app://opensteer/" };
    const stockSender = Object.assign(new EventEmitter(), {
      id: 12,
      mainFrame: stockFrame,
      isDestroyed: () => false,
      postMessage: vi.fn(),
    });
    const stockEvent = {
      sender: stockSender,
      senderFrame: stockFrame,
    } as unknown as IpcMainInvokeEvent;
    await handler(stockEvent, {
      bridgeToken: "b".repeat(43),
      input: { requestId: "req-3" },
    });
    expect(openMediaPort).toHaveBeenCalledWith(12, {}, expect.anything());
  });
});
