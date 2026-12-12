import type { PluginSummaryView } from "@opensteer/protocol";
import { useCallback, useState } from "react";
import { appCover, appCoverPaint, appOrigin, sameAppOrigin } from "../host/app-presentation.js";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { usePluginIcon } from "./use-plugin-icon.js";

/** The same identity in the launcher, search and Apps. Only the Host supplies artwork. */
export function useAppCover(hostClient: HostClient, plugin: PluginSummaryView) {
  const { taskId } = plugin;
  const origin = useHostSelector(
    hostClient,
    useCallback((snapshot: HostSnapshot) => appOrigin(snapshot, taskId), [taskId]),
    sameAppOrigin,
  );
  const cover = appCover(plugin, origin?.mark ?? null);
  const image = usePluginIcon(hostClient, plugin.iconRef);
  const [failed, setFailed] = useState<string | null>(null);
  return {
    origin,
    cover,
    paint: appCoverPaint[cover.color],
    image: image && image !== failed ? image : null,
    onError: () => setFailed(image ?? null),
  };
}
