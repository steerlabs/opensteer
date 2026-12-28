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
  const searchable = query.length > 0 && query.length <= 256;
  const [page, setPage] = useState<{
    client: HostClient;
    query: string;
    matches: TaskMessageMatch[];
    status: "done" | "failed";
  }>();
  useEffect(() => {
    setPage(undefined);
    if (!searchable) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await client.rpc["tasks.search"]({ query }, { signal: controller.signal });
        if (!controller.signal.aborted)
          setPage(
            result.ok
              ? { client, query, matches: result.data.matches, status: "done" }
              : { client, query, matches: emptyMatches, status: "failed" },
          );
      } catch {
        // Local task and tab matches remain usable offline.
        if (!controller.signal.aborted)
          setPage({ client, query, matches: emptyMatches, status: "failed" });
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, query, searchable]);
  const settled = page?.client === client && page.query === query ? page : undefined;
  const status = !searchable ? "idle" : (settled?.status ?? "searching");
  return {
    matches: settled ? settled.matches : emptyMatches,
    status,
    emptyText: (loadedOnly: string, none: string) =>
      status === "searching"
        ? `Searching messages for “${query}”…`
        : status === "failed"
          ? `${loadedOnly} Couldn’t search messages.`
          : none,
  };
}
