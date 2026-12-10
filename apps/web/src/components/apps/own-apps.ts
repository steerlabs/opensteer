import type { CSSProperties } from "react";
import {
  appCover,
  appOrigin,
  markColorPaint,
  sameAppOrigin,
  type HostClient,
  type PluginsList,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import type { PluginSummaryView } from "@opensteer/protocol";
import { act } from "../use-action.js";
import type { WorkspaceNavigation } from "../workspace/navigation.js";

/** The person's own Opensteer apps: the plugins that have a page to open. */
export const ownAppsFilter = { hasPage: true } as const;

/**
 * An app's tile: the glyph and colour it wears, from the task that made it when
 * there is one, and that task.
 */
export function useAppCover(hostClient: HostClient, plugin: PluginSummaryView) {
  const origin = useHostSelector(
    hostClient,
    (snapshot) => appOrigin(snapshot, plugin.taskId),
    sameAppOrigin,
  );
  const cover = appCover(plugin, origin?.mark ?? null);
  const paint = markColorPaint[cover.color];
  return {
    icon: cover.icon,
    origin,
    style: {
      "--app-cover-from": paint.tile[0],
      "--app-cover-to": paint.tile[1],
    } as CSSProperties,
  };
}

/** Opens an app as a tab and shows it in the middle; the list says it is opening until then. */
export function openAppTab(
  hostClient: HostClient,
  list: PluginsList,
  nav: WorkspaceNavigation,
  pluginId: string,
): void {
  const show = nav.beginPlaceOperation();
  void list.track(pluginId, "open", async () => {
    const tab = await act(hostClient, { label: "open this plugin", done: "opened" }, () =>
      hostClient.openTab({ kind: "plugin", pluginId }),
    );
    show({ kind: "tab", tabId: tab.tabId });
  });
}
