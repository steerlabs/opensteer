import { useState } from "react";
import type { HostClient } from "@opensteer/client/host";
import { pluginInstalledReader } from "@opensteer/client/plugins";
import { usePagedList } from "@opensteer/client/react";
import type { PluginsInstalledFilter } from "@opensteer/protocol";
import { readWords } from "../use-action.js";

export function useMoreInstalledPlugins(
  client: HostClient,
  cursor: string | null,
  filter: PluginsInstalledFilter,
) {
  const key = cursor ? JSON.stringify([filter.hasPage, filter.query, cursor]) : null;
  const [opened, setOpened] = useState<string | null>(null);
  const active = key !== null && opened === key;
  const pages = usePagedList(
    active && cursor ? pluginInstalledReader(client, cursor, filter) : null,
    key ?? "",
    client,
  );
  return {
    items: pages.items,
    hasMore: Boolean((active ? pages.nextCursor : cursor) || pages.loading || pages.error),
    loading: pages.loading || pages.loadingMore,
    error: readWords(pages.error),
    more() {
      if (!active) setOpened(key);
      else if (pages.error) pages.reload();
      else pages.more();
    },
  };
}
