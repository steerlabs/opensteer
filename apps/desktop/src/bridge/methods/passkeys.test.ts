import { expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import { createId } from "@opensteer/core";
import { desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
import type { DesktopBridgeContext } from "../context.js";
import { passkeyHandlers } from "./passkeys.js";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";

const requestId = "e2799da2-9fe9-438e-a160-47e275ee2703";
const frameId = "9d4c2c2b-0907-4b64-9a4e-83f2de9b7b11";

function hostedRequest() {
  return {
    frameId,
    requestId: "webauthn-1",
    op: "get" as const,
    origin: "https://login.example.test",
    committedUrl: "https://login.example.test/signin",
    rpId: "example.test",
    options: { challenge: "AQID", rpId: "example.test" },
    timeoutMs: 60_000,
  };
}

it.each(["app://opensteer/workspaces", "https://example.test"])(
  "authorizes the passkey method for %s",
  async (url) => {
    const frame = { url };
    const sender = { mainFrame: frame };
    const present = vi.fn(async () => {});
    const performHosted = vi.fn(async () => ({ responseJson: '{"id":"ok"}' }));
    const cancelHosted = vi.fn();
    const context = {
      options: {
        bridgeToken: "capability",
        passkeys: { available: () => true, present, performHosted, cancelHosted },
      },
    } as unknown as DesktopBridgeContext;
    const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    const handlers = new Map(passkeyHandlers(context));
    const presentHandler = handlers.get(desktopBridgeChannels.passkeyPresent)!;
    const performHandler = handlers.get(desktopBridgeChannels.passkeyHostedPerform)!;
    const cancelHandler = handlers.get(desktopBridgeChannels.passkeyHostedCancel)!;

    if (url.startsWith("https:")) {
      await expect(
        presentHandler(event, { bridgeToken: "capability", input: { requestId } }),
      ).rejects.toThrow();
      await expect(
        performHandler(event, { bridgeToken: "capability", input: hostedRequest() }),
      ).rejects.toThrow();
      await expect(
        Promise.resolve().then(() =>
          cancelHandler(event, { bridgeToken: "capability", input: { frameId } }),
        ),
      ).rejects.toThrow();
      expect(present).not.toHaveBeenCalled();
      expect(performHosted).not.toHaveBeenCalled();
      expect(cancelHosted).not.toHaveBeenCalled();
    } else {
      await presentHandler(event, { bridgeToken: "capability", input: { requestId } });
      expect(present).toHaveBeenCalledExactlyOnceWith(sender, requestId);

      const res = await performHandler(event, {
        bridgeToken: "capability",
        input: hostedRequest(),
      });
      expect(res).toEqual({ responseJson: '{"id":"ok"}' });
      expect(performHosted).toHaveBeenCalledExactlyOnceWith(sender, hostedRequest());

      cancelHandler(event, {
        bridgeToken: "capability",
        input: { frameId, requestId: "webauthn-1" },
      });
      expect(cancelHosted).toHaveBeenCalledExactlyOnceWith(sender, {
        frameId,
        requestId: "webauthn-1",
      });

      // Wrong bridgeToken, extra fields, and sub-frame callers must all be rejected.
      await expect(
        presentHandler(event, { bridgeToken: "wrong", input: { requestId } }),
      ).rejects.toThrow();
      await expect(
        presentHandler(event, {
          bridgeToken: "capability",
          input: { requestId, origin: "https://example.test" },
        }),
      ).rejects.toThrow();
      await expect(
        presentHandler({ ...event, senderFrame: { url } } as unknown as IpcMainInvokeEvent, {
          bridgeToken: "capability",
          input: { requestId },
        }),
      ).rejects.toThrow();
      await expect(
        performHandler(event, { bridgeToken: "wrong", input: hostedRequest() }),
      ).rejects.toThrow();
      await expect(
        performHandler({ ...event, senderFrame: { url } } as unknown as IpcMainInvokeEvent, {
          bridgeToken: "capability",
          input: hostedRequest(),
        }),
      ).rejects.toThrow();
      await expect(
        performHandler(event, {
          bridgeToken: "capability",
          input: { ...hostedRequest(), extra: true },
        }),
      ).rejects.toThrow();
    }
  },
);

it("refuses hosted passkey perform and cancel from a Home's own UI (caller.kind === 'home')", async () => {
  const homeOrigin = desktopHomeUiOrigin(createId("deployment"));
  const frame = { url: `${homeOrigin}/workspaces` };
  const sender = { mainFrame: frame };
  const present = vi.fn(async () => {});
  const performHosted = vi.fn(async () => ({ responseJson: '{"id":"ok"}' }));
  const cancelHosted = vi.fn();
  const context = {
    options: {
      bridgeToken: "capability",
      homeUi: { admits: (origin: string) => origin === homeOrigin },
      passkeys: { available: () => true, present, performHosted, cancelHosted },
    },
  } as unknown as DesktopBridgeContext;
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const handlers = new Map(passkeyHandlers(context));
  const availableHandler = handlers.get(desktopBridgeChannels.passkeyAvailable)!;
  const presentHandler = handlers.get(desktopBridgeChannels.passkeyPresent)!;
  const performHandler = handlers.get(desktopBridgeChannels.passkeyHostedPerform)!;
  const cancelHandler = handlers.get(desktopBridgeChannels.passkeyHostedCancel)!;

  // Local passkey handlers remain admitted for a Home's own UI.
  expect(availableHandler(event, { bridgeToken: "capability", input: undefined })).toBe(true);
  await presentHandler(event, { bridgeToken: "capability", input: { requestId } });
  expect(present).toHaveBeenCalledExactlyOnceWith(sender, requestId);

  // Hosted passkey perform and cancel MUST be refused for caller.kind === "home".
  await expect(
    performHandler(event, { bridgeToken: "capability", input: hostedRequest() }),
  ).rejects.toThrow();
  await expect(
    Promise.resolve().then(() =>
      cancelHandler(event, { bridgeToken: "capability", input: { frameId } }),
    ),
  ).rejects.toThrow();
  expect(performHosted).not.toHaveBeenCalled();
  expect(cancelHosted).not.toHaveBeenCalled();
});
