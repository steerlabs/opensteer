import type { FileSearchAnswer, FoundFile } from "@opensteer/protocol";
import { useEffect, useState } from "react";
import type { FileSearchPlace, HostClient } from "../host/client.js";
import { useTimesLive } from "./use-times-live.js";

/** One search per pause in typing, not per letter. */
const pauseMs = 120;
const waitMs = 20_000;

export interface FileSearchState {
  readonly entries: readonly FoundFile[];
  /** Nothing has answered for this place yet. */
  readonly searching: boolean;
  /** Why there is nothing to list, when the folder could not be searched. */
  readonly trouble: Exclude<FileSearchAnswer["status"], "ok"> | "failed" | null;
}
const idle: FileSearchState = { entries: [], searching: false, trouble: null };

/**
 * Files of a task's folder for what is typed after `@`, null while nothing is. The last answer
 * stays while the next is on its way, so the list never empties between letters. A search the Home
 * was not here for is made again once it is.
 */
export function useFileSearch(
  client: Pick<HostClient, "searchFiles" | "getSnapshot" | "subscribe"> | null,
  place: FileSearchPlace | null,
  query: string | null,
): FileSearchState {
  const where = place === null ? null : JSON.stringify(place);
  const [held, setHeld] = useState<{ readonly where: string; readonly state: FileSearchState }>();
  const active = query !== null;
  const times = useTimesLive(client);
  useEffect(() => {
    if (client === null || where === null || query === null) return;
    const lifetime = new AbortController();
    const timer = setTimeout(() => {
      void client
        .searchFiles(
          JSON.parse(where) as FileSearchPlace,
          query,
          AbortSignal.any([lifetime.signal, AbortSignal.timeout(waitMs)]),
        )
        .then(
          (answer): FileSearchState =>
            answer.status === "ok"
              ? { entries: answer.entries, searching: false, trouble: null }
              : { entries: [], searching: false, trouble: answer.status },
          (): FileSearchState => ({ entries: [], searching: false, trouble: "failed" }),
        )
        .then((state) => {
          if (!lifetime.signal.aborted) setHeld({ where, state });
        });
    }, pauseMs);
    return () => {
      clearTimeout(timer);
      lifetime.abort();
    };
  }, [client, query, where, times]);
  // The next `@` starts from what the folder holds then.
  useEffect(() => {
    if (!active) setHeld(undefined);
  }, [active]);
  if (client === null || where === null || !active) return idle;
  return held?.where === where ? held.state : { ...idle, searching: true };
}
