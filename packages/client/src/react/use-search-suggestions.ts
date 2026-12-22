import { useEffect, useMemo, useState } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { parseNavigationInput } from "../host/navigation-input.js";
import { unwrapRpcResult } from "../host/rpc-result.js";
import { useHostSelector } from "./use-host-snapshot.js";

/** Longer text is not a search anyone finishes from a suggestion. */
const longestQuery = 200;
/** The least time between two requests to one Home, however fast the person types. */
const requestSpacingMs = 100;
const lastRequest = new WeakMap<HostClient, number>();
const none: readonly string[] = [];

const canSuggest = (snapshot: HostSnapshot) =>
  snapshot.searchSuggestionsAvailable === true && snapshot.connection === "connected";

/** Whether searches are suggested here now: the Home offers them and the person keeps them on. */
export function useSuggestsSearches(client: HostClient): boolean {
  return useHostSelector(client, canSuggest) && client.browserPreferences.showSearchSuggestions;
}

/**
 * Google's suggestions for `typed`, asked of the Home while `active`: none for an address, without
 * a connection, or once the person turns them off. An answer to words since changed is dropped.
 * Until the new one arrives, the rows that still start with what is typed stay in place, so the
 * list never empties between two letters.
 */
export function useSearchSuggestions(
  client: HostClient,
  typed: string,
  active: boolean,
): readonly string[] {
  const [answer, setAnswer] = useState({ query: "", rows: none });
  const suggests = useSuggestsSearches(client);
  const input = parseNavigationInput(typed);
  const query =
    active && suggests && input.kind === "search" && input.query.length <= longestQuery
      ? input.query
      : null;
  useEffect(() => {
    if (query === null) return;
    let current = true;
    const waited = performance.now() - (lastRequest.get(client) ?? -Infinity);
    const timer = setTimeout(
      () => {
        lastRequest.set(client, performance.now());
        void client.rpc["browser.searchSuggestions.get"]({ query })
          .then(unwrapRpcResult)
          .catch(() => none)
          .then((rows) => {
            if (current) setAnswer({ query, rows });
          });
      },
      Math.max(0, Math.ceil(requestSpacingMs - waited)),
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [client, query]);
  return useMemo(() => {
    if (query === null) return none;
    if (answer.query === query) return answer.rows;
    const start = query.toLocaleLowerCase();
    return answer.rows.filter((row) => row.toLocaleLowerCase().startsWith(start));
  }, [answer, query]);
}
