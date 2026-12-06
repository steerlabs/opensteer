import { pluginChangeAffects } from "@opensteer/client/plugins";
import type { PluginResourceCategory } from "@opensteer/protocol";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import { presentClientIssue } from "@opensteer/client/feedback";
import { useMemo, useRef } from "react";
import { createClientRead } from "@opensteer/client/reads";
import { useClientRead } from "@opensteer/client/react";
import { useShell } from "../app-shell.js";

/**
 * One settings read through the shared read owner: it keeps what it showed
 * through an outage and says only its own failure, never the connection's.
 */
export function useSettingsRead<T>(
  read: () => Promise<T>,
  key: string,
  remember = false,
  interest?: {
    readonly pluginId?: string;
    readonly categories?: readonly PluginResourceCategory[];
  },
  label = "settings",
  /** A personal resource whose revision also makes this read stale. */
  staleWith?: PersonalResourceKind,
) {
  const { hostClient } = useShell();
  const current = useRef(read);
  current.current = read;
  const watched = useRef(interest);
  watched.current = interest;
  const resource = useMemo(
    () =>
      createClientRead(hostClient, {
        key,
        label,
        remember: remember ? "across-mounts" : false,
        read: () => current.current(),
        subscribeInvalidation: (listener) => {
          const releasePlugins = hostClient.subscribePluginsChanged((change) => {
            const { categories, pluginId } = watched.current ?? {};
            if (pluginId && change.pluginIds && !change.pluginIds.includes(pluginId)) return;
            if (pluginChangeAffects(change, categories)) listener();
          });
          if (!staleWith) return releasePlugins;
          const releaseResource = hostClient.watchPersonalResource(staleWith, listener);
          return () => {
            releasePlugins();
            releaseResource();
          };
        },
      }),
    [hostClient, key, remember, label, staleWith],
  );
  const state = useClientRead(resource);
  return {
    ...state,
    error: state.issue ? presentClientIssue(state.issue).title : null,
    reload: state.refresh,
  };
}
