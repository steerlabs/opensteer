import {
  DesktopTelemetryStateSchema,
  RendererTelemetryPayloadSchema,
} from "@opensteer/protocol/desktop";
import { z } from "zod";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";
import {
  assertAuthorizedRenderer,
  trackRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

export function telemetryHandlers(
  context: DesktopBridgeContext,
): ReadonlyArray<readonly [string, DesktopBridgeHandler]> {
  const telemetry = context.options.telemetry;
  if (!telemetry) return [];
  return [
    [
      desktopBridgeChannels.getTelemetry,
      (event, envelope) => {
        assertAuthorizedRenderer(context, event, envelope);
        z.undefined().parse(envelope.input);
        trackRenderer(context.telemetrySenders, event.sender);
        return DesktopTelemetryStateSchema.parse(telemetry.state());
      },
    ],
    [
      desktopBridgeChannels.setTelemetryEnabled,
      async (event, envelope) => {
        assertAuthorizedRenderer(context, event, envelope);
        trackRenderer(context.telemetrySenders, event.sender);
        return DesktopTelemetryStateSchema.parse(
          await telemetry.setEnabled(z.boolean().parse(envelope.input)),
        );
      },
    ],
    [
      desktopBridgeChannels.acknowledgeTelemetryNotice,
      async (event, envelope) => {
        assertAuthorizedRenderer(context, event, envelope);
        z.undefined().parse(envelope.input);
        trackRenderer(context.telemetrySenders, event.sender);
        return DesktopTelemetryStateSchema.parse(await telemetry.acknowledgeNotice());
      },
    ],
    [
      desktopBridgeChannels.recordTelemetry,
      (event, envelope) => {
        assertAuthorizedRenderer(context, event, envelope);
        telemetry.record(RendererTelemetryPayloadSchema.parse(envelope.input));
      },
    ],
  ];
}
