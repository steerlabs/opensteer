import { type HostClient } from "@opensteer/client/host";
import type { PluginChange, PluginResourceCategory } from "@opensteer/protocol";
import { readLine, useScreenRead } from "../ui/client-feedback.js";

/** Which `host.plugins-changed` notices reread a screen: its categories, and one plugin's record. */
export interface PluginReadInterest {
  readonly categories?: readonly PluginResourceCategory[];
  readonly pluginId?: string;
}

/**
 * Whether a change notice concerns a read. A notice naming the plugins whose records changed
 * (`pluginIds`) skips a read of another plugin; one naming categories skips a read of none of them.
 */
export function pluginChangeConcerns(
  change: Pick<PluginChange, "categories" | "pluginIds">,
  interest?: PluginReadInterest,
) {
  if (interest?.pluginId && change.pluginIds && !change.pluginIds.includes(interest.pluginId))
    return false;
  return (
    !change.categories ||
    change.categories.some((category) => interest?.categories?.includes(category) ?? false)
  );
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
        if (pluginChangeConcerns(change, interest)) invalidate();
      }),
  });
  const line = readLine(state, state.refresh);
  return { ...state, line, error: line?.text ?? null, reload: state.refresh };
}
