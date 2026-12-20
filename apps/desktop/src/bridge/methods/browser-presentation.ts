import { z } from "zod";
import {
  DesktopBrowserLocalProfilesSchema,
  DesktopBrowserNavigationAvailableSchema,
  DesktopBrowserPresentationLocalInputSchema,
  DesktopBrowserPresentInputSchema,
  DesktopBrowserPresentResultSchema,
  DesktopBrowserPresentationUpdateInputSchema,
  DesktopBrowserPresentationUpdateResultSchema,
  DesktopBrowserPresentationTargetSchema,
  DesktopBrowserOverlayInputSchema,
  DesktopBrowserOverlaySourceSchema,
  DesktopBrowserFindInputSchema,
  DesktopBrowserGlassInputSchema,
  DesktopBrowserAutofillInputSchema,
  DesktopBrowserExtensionActivationSchema,
  DesktopBrowserExtensionRemovalSchema,
  DesktopBrowserExtensionsSchema,
} from "@opensteer/protocol/desktop";
import { BrowserPresentationUnavailable } from "../browser-presentation-result.js";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";
import {
  assertAuthorizedRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

export function browserPresentationHandlers(
  context: DesktopBridgeContext,
): ReadonlyArray<readonly [string, DesktopBridgeHandler]> {
  context.options.browserPresentation?.observeAccess?.(context.options.access);
  const handler =
    <T>(
      schema: z.ZodType<T>,
      action: (
        manager: NonNullable<typeof context.options.browserPresentation>,
        sender: Electron.WebContents,
        input: T,
      ) => unknown,
    ): DesktopBridgeHandler =>
    async (event, envelope) => {
      assertAuthorizedRenderer(context, event, envelope);
      const input = schema.parse(envelope.input);
      const manager = context.options.browserPresentation;
      if (!manager) throw new Error("Native browser presentation is unavailable.");
      try {
        return { ok: true, value: await action(manager, event.sender, input) };
      } catch (error) {
        if (error instanceof BrowserPresentationUnavailable)
          return { ok: false, reason: error.reason };
        throw error;
      }
    };
  return [
    [
      desktopBridgeChannels.browserNavigationAvailable,
      handler(DesktopBrowserNavigationAvailableSchema, (manager, sender, input) =>
        manager.setNavigationAvailable(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserIsLocal,
      handler(DesktopBrowserPresentationLocalInputSchema, (manager, _sender, input) =>
        manager.isLocal(input.sessionId),
      ),
    ],
    [
      desktopBridgeChannels.browserLocalProfiles,
      handler(z.undefined(), async (manager) =>
        DesktopBrowserLocalProfilesSchema.parse(await manager.localProfiles()),
      ),
    ],
    [
      desktopBridgeChannels.browserPresent,
      handler(DesktopBrowserPresentInputSchema, async (manager, sender, input) =>
        DesktopBrowserPresentResultSchema.parse(await manager.present(sender, input)),
      ),
    ],
    [
      desktopBridgeChannels.browserPresentationUpdate,
      handler(DesktopBrowserPresentationUpdateInputSchema, async (manager, sender, input) =>
        DesktopBrowserPresentationUpdateResultSchema.parse(await manager.update(sender, input)),
      ),
    ],
    [
      desktopBridgeChannels.browserPresentationRelease,
      handler(DesktopBrowserPresentationTargetSchema, (manager, sender, input) =>
        manager.release(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserFrameOrigin,
      handler(
        z.object({ id: z.uuid(), origin: z.string().max(512).nullable() }),
        (_manager, sender, { id, origin }) => {
          if (!context.options.setBrowserOrigin) throw new Error("Browser frames are unavailable.");
          context.options.setBrowserOrigin(sender.id, id, origin);
        },
      ),
    ],
    [
      desktopBridgeChannels.browserFrameScreenAwake,
      handler(z.strictObject({ id: z.uuid(), on: z.boolean() }), (_manager, sender, { id, on }) => {
        context.options.setBrowserScreenAwake?.(sender.id, id, on);
      }),
    ],
    [
      desktopBridgeChannels.browserPersonPresent,
      handler(z.undefined(), (manager, sender) => manager.personPresent(sender)),
    ],
    [
      desktopBridgeChannels.browserWindowFocused,
      handler(z.undefined(), (manager, sender) => manager.windowFocused(sender)),
    ],
    [
      desktopBridgeChannels.browserAcquireOverlay,
      handler(DesktopBrowserOverlayInputSchema, (manager, sender, input) =>
        manager.acquireOverlay(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserReleaseOverlay,
      handler(DesktopBrowserOverlayInputSchema, (manager, sender, input) =>
        manager.releaseOverlay(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserDescribeOverlay,
      handler(DesktopBrowserOverlaySourceSchema, (manager, sender, input) =>
        manager.describeOverlay(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserFind,
      handler(DesktopBrowserFindInputSchema, (manager, sender, input) =>
        manager.find(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserStopFind,
      handler(DesktopBrowserPresentationTargetSchema, (manager, sender, input) =>
        manager.stopFind(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserExitFullscreen,
      handler(DesktopBrowserPresentationTargetSchema, (manager, sender, input) =>
        manager.exitFullscreen(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserSetAutofill,
      handler(DesktopBrowserAutofillInputSchema, (manager, sender, input) =>
        manager.setAutofill(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserSetGlass,
      handler(DesktopBrowserGlassInputSchema, (manager, sender, input) =>
        manager.setGlass(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserFocusPage,
      handler(DesktopBrowserPresentationTargetSchema, (manager, sender, input) =>
        manager.focusPage(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserExtensions,
      handler(DesktopBrowserPresentationTargetSchema, async (manager, sender, input) =>
        DesktopBrowserExtensionsSchema.nullable().parse(await manager.extensions(sender, input)),
      ),
    ],
    [
      desktopBridgeChannels.browserActivateExtension,
      handler(DesktopBrowserExtensionActivationSchema, (manager, sender, input) =>
        manager.activateExtension(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserRemoveExtension,
      handler(DesktopBrowserExtensionRemovalSchema, (manager, sender, input) =>
        manager.removeExtension(sender, input),
      ),
    ],
    [
      desktopBridgeChannels.browserOpenExtensionStore,
      handler(DesktopBrowserPresentationTargetSchema, (manager, sender, input) =>
        manager.openExtensionStore(sender, input),
      ),
    ],
  ];
}
