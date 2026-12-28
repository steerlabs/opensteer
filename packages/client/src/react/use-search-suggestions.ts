import { useEffect, useState, useSyncExternalStore } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { parseNavigationInput } from "../host/navigation-input.js";
import { unwrapRpcResult } from "../host/rpc-result.js";
import { useHostSelector } from "./use-host-snapshot.js";

/** Longer text is not a search anyone finishes from a suggestion. */
const longestQuery = 200;
/** One word with a slash in it reads as an address, or as one being typed. */
const addressLike = /^\S*\/\S*$/u;
/** The least time between two requests to one Home, however fast the person types. */
const requestSpacingMs = 100;
const lastRequest = new WeakMap<HostClient, number>();
const none: readonly string[] = [];

const canSuggest = (snapshot: HostSnapshot) => snapshot.connection === "connected";

/** Whether searches are suggested here now: the Home is reached and the person keeps them on. */
export function useSuggestsSearches(client: HostClient): boolean {
  const preferences = client.browserPreferences;
  const read = () => preferences.showSearchSuggestions;
  const enabled = useSyncExternalStore(preferences.subscribe, read, read);
  return useHostSelector(client, canSuggest) && enabled;
}

/**
 * Google's suggestions for `typed`, asked of the Home while `active`: none for an address, without
 * a connection, or once the person turns them off. An answer to words since changed is dropped, and
 * the last one stays while the search is still being typed, so the list never empties before the
 * next.
 */
export function useSearchSuggestions(
  client: HostClient,
  typed: string,
  active: boolean,
): readonly string[] {
  const [answer, setAnswer] = useState<{
    readonly client: HostClient;
    readonly rows: readonly string[];
  } | null>(null);
  const suggests = useSuggestsSearches(client);
  const input = parseNavigationInput(typed);
  const query =
    active &&
    suggests &&
    input.kind === "search" &&
    input.query.length <= longestQuery &&
    !addressLike.test(input.query)
      ? input.query
      : null;
  // An answer goes with its search, and never to another Home.
  if (answer !== null && (query === null || answer.client !== client)) setAnswer(null);
  useEffect(() => {
    if (query === null) return;
    let current = true;
    const waited = performance.now() - (lastRequest.get(client) ?? -Infinity);
    const timer = setTimeout(
      () => {
        if (!client.browserPreferences.showSearchSuggestions) return;
        lastRequest.set(client, performance.now());
        void client.rpc["browser.searchSuggestions.get"]({ query })
          .then(unwrapRpcResult)
          .catch(() => none)
          .then((rows) => {
            if (current) setAnswer({ client, rows });
          });
      },
      Math.max(0, Math.ceil(requestSpacingMs - waited)),
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [client, query]);
  return answer?.rows ?? none;
}
