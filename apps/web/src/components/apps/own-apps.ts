import type { HostClient, PluginsList } from "@opensteer/client/host";
import { act } from "../use-action.js";
import type { WorkspaceNavigation } from "../workspace/navigation.js";

/** The person's own Opensteer apps: the plugins that have a page to open. */
export const ownAppsFilter = { hasPage: true } as const;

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
