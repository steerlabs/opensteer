import {
  DesktopDownloadActionResultSchema,
  DesktopDownloadsSnapshotSchema,
  DesktopDownloadTargetSchema,
} from "@opensteer/protocol/desktop";
import { z } from "zod";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";
import {
  assertAuthorizedRenderer,
  trackRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

export function downloadsHandlers(
  context: DesktopBridgeContext,
): ReadonlyArray<readonly [string, DesktopBridgeHandler]> {
  return [
    [
      desktopBridgeChannels.getDownloads,
      (event, envelope) => {
        const caller = assertAuthorizedRenderer(context, event, envelope);
        z.undefined().parse(envelope.input);
        // Changes reach a window from its first read on, so a read never trails one.
        trackRenderer(context.downloadsSenders, event.sender);
        const home = caller.kind === "home" ? caller.deploymentId : undefined;
        return DesktopDownloadsSnapshotSchema.parse(context.options.downloads.snapshot(home));
      },
    ],
    ...(["open", "show", "cancel"] as const).map(
      (action) =>
        [
          desktopBridgeChannels[`${action}Download`],
          async (event, envelope) => {
            const caller = assertAuthorizedRenderer(context, event, envelope);
            const { id } = DesktopDownloadTargetSchema.parse(envelope.input);
            const home = caller.kind === "home" ? caller.deploymentId : undefined;
            return DesktopDownloadActionResultSchema.parse(
              await context.options.downloads[action](id, home),
            );
          },
        ] as const satisfies readonly [string, DesktopBridgeHandler],
    ),
  ];
}
