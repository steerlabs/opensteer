import type { HostClient } from "@opensteer/client/host";
import { pluginInstalledReader } from "@opensteer/client/plugins";
import { usePagedList, usePluginsList } from "@opensteer/client/react";
import { useState } from "react";

/**
 * The installed plugins one screen shows: the first page from the shared list, which rereads on a
 * plugins change while `enabled`, and the pages after it only once asked for, from where it ended.
 * Apps asks with `hasPage`; Settings → Plugins with no filter.
 */
export function useInstalledPlugins(
  host: HostClient,
  options: { readonly hasPage?: boolean; readonly query?: string; readonly enabled?: boolean } = {},
) {
  const { hasPage, query, enabled } = options;
  const filter = {
    ...(hasPage !== undefined ? { hasPage } : {}),
    ...(query?.trim() ? { query: query.trim() } : {}),
  };
  const { list, state } = usePluginsList(host, {
    ...filter,
    ...(enabled !== undefined ? { enabled } : {}),
  });
  const cursor = state.cursor;
  const [showingMore, setShowingMore] = useState<string | null>(null);
  const showing = cursor !== null && showingMore === cursor;
  const more = usePagedList(
    showing ? pluginInstalledReader(host, cursor, filter) : null,
    `installed-more:${JSON.stringify(filter)}:${cursor}`,
    host,
  );
  const plugins = state.plugins && showing ? [...state.plugins, ...more.items] : state.plugins;
  const nextCursor = showing ? more.nextCursor : cursor;
  return {
    list,
    state,
    plugins,
    /** Whether a further page can be asked for, or is being read. */
    hasMore: Boolean(plugins?.length && (nextCursor || more.loading)),
    loadingMore: more.loading || more.loadingMore,
    moreError: more.error,
    showMore: () => (showing ? more.more() : setShowingMore(cursor)),
  };
}
