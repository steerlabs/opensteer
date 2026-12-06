import { MessageChannelMain, type WebContents } from "electron";
import { DeploymentIdSchema } from "@opensteer/core";
import { z } from "zod";
import {
  DesktopCancelHostRequestInputSchema,
  DesktopCloseHostWebSocketInputSchema,
  DesktopHostWebSocketCommandSchema,
  DesktopOpenHostWebSocketInputSchema,
  DesktopOpenHostWebSocketResultSchema,
} from "@opensteer/protocol/desktop";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";
import {
  assertAuthorizedRenderer,
  bindHomeDeployment,
  bindToDocument,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

export const handleCancelHostRequest =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    context.options.hostTransport.cancelRequest(
      DesktopCancelHostRequestInputSchema.parse(envelope.input),
    );
  };

export const handleOpenHostWebSocket =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    trackHostSender(context, event.sender);
    const parsed = DesktopOpenHostWebSocketInputSchema.parse(envelope.input);
    const expectedDeploymentId = bindHomeDeployment(caller, parsed.expectedDeploymentId);
    const result = await context.options.hostTransport.openWebSocket(
      event.sender.id,
      { ...parsed, expectedDeploymentId },
      (message) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send(desktopBridgeChannels.hostWebSocketEvent, message);
        }
      },
    );
    return DesktopOpenHostWebSocketResultSchema.parse(result);
  };

const DesktopOpenHostMediaPortInputSchema = z.strictObject({
  requestId: z.string().min(1).max(128),
  expectedDeploymentId: DeploymentIdSchema.optional(),
});

export const handleOpenHostMediaPort =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    trackHostSender(context, event.sender);
    const parsed = DesktopOpenHostMediaPortInputSchema.parse(envelope.input);
    // Home UI callers are always pinned to their own Home even if they omit expectedDeploymentId.
    const expectedDeploymentId = bindHomeDeployment(caller, parsed.expectedDeploymentId);
    const { port1, port2 } = new MessageChannelMain();
    try {
      await context.options.hostTransport.openMediaPort(
        event.sender.id,
        expectedDeploymentId !== undefined ? { expectedDeploymentId } : {},
        port1,
      );
      if (event.sender.isDestroyed()) {
        port1.close();
        port2.close();
        return { ok: false };
      }
      event.sender.postMessage(
        desktopBridgeChannels.hostMediaPort,
        { requestId: parsed.requestId },
        [port2],
      );
      return { ok: true };
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
  };

export const handleSendHostWebSocket =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    context.options.hostTransport.sendWebSocket(
      event.sender.id,
      DesktopHostWebSocketCommandSchema.parse(envelope.input),
    );
  };

export const handleCloseHostWebSocket =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    context.options.hostTransport.closeWebSocket(
      event.sender.id,
      DesktopCloseHostWebSocketInputSchema.parse(envelope.input),
    );
  };

function trackHostSender(context: DesktopBridgeContext, sender: WebContents): void {
  if (context.trackedHostSenders.has(sender.id)) return;
  context.trackedHostSenders.add(sender.id);
  // A document's sockets end with it: the next document opens its own.
  bindToDocument(sender, () => {
    context.trackedHostSenders.delete(sender.id);
    context.options.hostTransport.closeSocketsForOwner(sender.id);
  });
}
