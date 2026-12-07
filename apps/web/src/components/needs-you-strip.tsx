import {
  isolatedPlainSentence,
  needsYouEntryKey,
  threadMark,
  type HostClient,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import type { NeedsYouEntry } from "@opensteer/protocol";
import { SentenceText } from "../ui/address-text.js";
import { useNeedsYouAgentRequest } from "./agent-work.js";
import { Icon } from "./icon.js";
import { AgentMark } from "./settings/agent-mark.js";
import { TaskMark } from "./workspace/task-mark.js";

/** Marks shown for several waiting entries: enough to say who asks, never a list. */
const shownMarks = 3;

type Directory = Parameters<typeof threadMark>[1];

/**
 * What waits on the person, in one slim line above Tasks: the one thing itself, or how many and
 * who asks. It answers nothing; it opens Needs you, where each is answered in full.
 */
export function NeedsYouStrip({
  client,
  onOpen,
}: {
  readonly client: HostClient;
  readonly onOpen: () => void;
}) {
  const page = useHostSelector(client, (snapshot) => snapshot.needsYou);
  const directory = useHostSelector(
    client,
    (snapshot): Directory => ({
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
  const count = page?.count ?? 0;
  if (count === 0 || !page) return null;
  const only = count === 1 ? page.entries[0] : undefined;
  return only ? (
    <OneNeedsYou directory={directory} entry={only} onOpen={onOpen} />
  ) : (
    <button
      aria-label={`${count} need you. Open Needs you`}
      className="side-needs-strip"
      onClick={onOpen}
      type="button"
    >
      <span aria-hidden className="side-needs__bang">
        !
      </span>
      <span className="side-needs-strip__text">{count} need you</span>
      <span aria-hidden className="side-needs-strip__marks">
        {page.entries.slice(0, shownMarks).map((entry) => (
          <EntryMark directory={directory} entry={entry} key={needsYouEntryKey(entry)} />
        ))}
      </span>
      <Icon className="side-needs-strip__chevron" name="chevron-right" />
    </button>
  );
}

function OneNeedsYou({
  directory,
  entry,
  onOpen,
}: {
  readonly directory: Directory;
  readonly entry: NeedsYouEntry;
  readonly onOpen: () => void;
}) {
  const agentRequest = useNeedsYouAgentRequest(entry);
  const title = agentRequest ? isolatedPlainSentence(agentRequest.listTitleParts) : entry.title;
  return (
    <button
      aria-label={`Needs you: ${title}`}
      className="side-needs-strip"
      onClick={onOpen}
      title={title}
      type="button"
    >
      <EntryMark directory={directory} entry={entry} />
      <span className="side-needs-strip__text">
        {agentRequest ? <SentenceText parts={agentRequest.listTitleParts} /> : entry.title}
      </span>
      <Icon className="side-needs-strip__chevron" name="chevron-right" />
    </button>
  );
}

/** Who asks: the agent's mark for an agent's request, the task's otherwise. */
function EntryMark({
  directory,
  entry,
}: {
  readonly directory: Directory;
  readonly entry: NeedsYouEntry;
}) {
  const agentRequest = useNeedsYouAgentRequest(entry);
  return agentRequest ? (
    <AgentMark identity={agentRequest.agent} />
  ) : (
    <TaskMark size={20} mark={threadMark(entry.originThreadId, directory)} />
  );
}
