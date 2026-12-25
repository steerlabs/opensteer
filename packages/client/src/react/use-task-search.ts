import { useEffect, useState } from "react";
import type { HostClient } from "../host/client.js";

export interface TaskMessageMatch {
  readonly threadId: string;
  readonly messageId: string;
  readonly title: string;
  readonly excerpt: string;
  /** Found by the task's name, on the Home: also a task older than the list has loaded. */
  readonly byTitle?: true | undefined;
}

const emptyMatches: TaskMessageMatch[] = [];

export function useTaskSearch(client: HostClient, text: string) {
  const query = text.trim();
  const [page, setPage] = useState<{
    client: HostClient;
    query: string;
    matches: TaskMessageMatch[];
  }>();
  useEffect(() => {
    setPage(undefined);
    if (!query || query.length > 256) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await client.rpc["tasks.search"]({ query }, { signal: controller.signal });
        if (!controller.signal.aborted && result.ok)
          setPage({ client, query, matches: result.data.matches });
      } catch {
        // Local task and tab matches remain usable offline.
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, query]);
  return page?.client === client && page.query === query ? page.matches : emptyMatches;
}
