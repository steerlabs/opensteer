import { DesktopPointShortcutSchema, DesktopPointStateSchema } from "@opensteer/protocol/desktop";
import { z } from "zod";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";
import {
  assertAuthorizedRenderer,
  trackRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

export function pointSettingsHandlers(
  context: DesktopBridgeContext,
): ReadonlyArray<readonly [string, DesktopBridgeHandler]> {
  const settings = context.options.pointSettings;
  if (!settings) return [];
  return [
    [
      desktopBridgeChannels.getPointSettings,
      (event, envelope) => {
        assertAuthorizedRenderer(context, event, envelope);
        z.undefined().parse(envelope.input);
        trackRenderer(context.pointSettingsSenders, event.sender);
        return DesktopPointStateSchema.parse(settings.state());
      },
    ],
    [
      desktopBridgeChannels.setPointEnabled,
      (event, envelope) => {
        assertAuthorizedRenderer(context, event, envelope);
        const enabled = z.boolean().parse(envelope.input);
        trackRenderer(context.pointSettingsSenders, event.sender);
        return DesktopPointStateSchema.parse(settings.setEnabled(enabled));
      },
    ],
    [
      desktopBridgeChannels.setPointShortcut,
      (event, envelope) => {
        assertAuthorizedRenderer(context, event, envelope);
        const shortcut = DesktopPointShortcutSchema.parse(envelope.input);
        trackRenderer(context.pointSettingsSenders, event.sender);
        return DesktopPointStateSchema.parse(settings.setShortcut(shortcut));
      },
    ],
  ];
}
