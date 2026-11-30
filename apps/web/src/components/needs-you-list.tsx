import { useEffect, useId, useState } from "react";
import { useHostSelector } from "@opensteer/client/react";
import { needsYouEntryKey, threadMark, type HostClient } from "@opensteer/client/host";
import type { NeedsYouEntry } from "@opensteer/protocol";
import { Dialog } from "./dialog.js";
import { NeedsYouRow } from "./needs-you-row.js";
import { presentFailure } from "./use-action.js";

export function NeedsYouList({
  client,
  onClose,
  onOpen,
}: {
  client: HostClient;
  onClose: () => void;
  onOpen: (entry: NeedsYouEntry) => void;
}) {
  const titleId = useId();
  const page = useHostSelector(client, (snapshot) => snapshot.needsYou);
  const summaries = useHostSelector(client, (snapshot) => snapshot.attentionSummaries);
  const count = useHostSelector(client, (snapshot) => snapshot.needsYouCount);
  const ready = useHostSelector(client, (snapshot) => snapshot.connection === "connected");
  const directory = useHostSelector(
    client,
    (snapshot) => ({
      threads: snapshot.threads,
      tasks: snapshot.tasks,
      activeTasks: snapshot.activeTasks,
      doneTasks: snapshot.doneTasks,
    }),
    (left, right) =>
      left.threads === right.threads &&
      left.tasks === right.tasks &&
      left.activeTasks === right.activeTasks &&
      left.doneTasks === right.doneTasks,
  );
  useEffect(() => {
    if (ready && count && page == null) void client.loadEarlierNeedsYou().catch(() => undefined);
  }, [client, count, page, ready, summaries]);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const loadMore = async () => {
    setLoading(true);
    setFailure(null);
    try {
      await client.loadEarlierNeedsYou();
    } catch (error) {
      setFailure(presentFailure(error, "load earlier requests"));
    } finally {
      setLoading(false);
    }
  };
  return (
    <Dialog labelledBy={titleId} title="Needs you" onClose={onClose}>
      {count === 0 || page?.entries.length === 0 ? <p>Nothing needs you.</p> : null}
      <ul className="side-list" aria-label="Needs you">
        {page === null &&
          summaries?.map((entry) => (
            <li key={entry.id}>
              {entry.title}
              {entry.preview ? <p>{entry.preview}</p> : null}
            </li>
          ))}
        {page?.entries.map((entry) => (
          <NeedsYouRow
            entry={entry}
            key={needsYouEntryKey(entry)}
            mark={threadMark(entry.originThreadId, directory)}
            onOpen={() => onOpen(entry)}
          />
        ))}
      </ul>
      {failure ? <p role="alert">{failure}</p> : null}
      {page?.window.hasMore ? (
        <button
          className="sidebar__more"
          type="button"
          disabled={loading}
          onClick={() => void loadMore()}
        >
          {loading ? "Loading…" : "Earlier requests"}
        </button>
      ) : null}
    </Dialog>
  );
}
