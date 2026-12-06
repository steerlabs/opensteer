import { type HostClient } from "@opensteer/client/host";
import { pluginChangeAffects } from "@opensteer/client/plugins";
import type { PluginResourceCategory } from "@opensteer/protocol";
import { readLine, useScreenRead } from "../ui/client-feedback.js";

/** Which `host.plugins-changed` notices reread a screen: its categories, and one plugin's record. */
export interface PluginReadInterest {
  readonly categories?: readonly PluginResourceCategory[];
  readonly pluginId?: string;
}

export function usePluginRead<T>(
  host: HostClient,
  read: (() => Promise<T>) | null,
  key: string,
  label: string,
  interest?: PluginReadInterest,
) {
  const state = useScreenRead(host, {
    key,
    label,
    read,
    subscribeInvalidation: (invalidate) =>
      host.subscribePluginsChanged((change) => {
        if (pluginChangeAffects(change, interest?.categories, interest?.pluginId)) invalidate();
      }),
  });
  const line = readLine(state, state.refresh);
  return { ...state, line, error: line?.text ?? null, reload: state.refresh };
}
