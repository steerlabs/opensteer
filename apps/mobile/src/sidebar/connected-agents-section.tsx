import {
  connectedAgentNamePart,
  connectedAgentNowRow,
  phoneSentence,
  sessionActionParts,
  type HostClient,
} from "@opensteer/client/host";
import {
  useConnectedAgentRowDistinctions,
  useConnectedAgentsSidebar,
} from "@opensteer/client/react";
import { View } from "react-native";
import { ConnectedAgentLine } from "../thread/connected-agent-line.js";
import { SectionLabel } from "../ui/primitives.js";
import { space } from "../theme.js";

export function ConnectedAgentsSection({
  host,
  onOpen,
}: {
  readonly host: HostClient;
  readonly onOpen: (threadId: string, requestId?: string) => void;
}) {
  // What each agent does now is the Home's live record; no session's history is read for it.
  const { work, sidebar } = useConnectedAgentsSidebar(host);
  const distinctions = useConnectedAgentRowDistinctions(host, work.agents);
  const activityRows = sidebar.groups.flatMap((group) =>
    group.rows
      .filter((row) => row.kind === "activity")
      .map((row) => ({ group, row })),
  );
  if (!work.agents.length && !activityRows.length) return null;
  return (
    <View style={{ marginBottom: space[12] }}>
      <View style={{ paddingHorizontal: space[12] }}>
        <SectionLabel>Connected agents</SectionLabel>
      </View>
      {work.agents.map((entry) => {
        const { agent, threadId, sessionId } = entry;
        const distinction = distinctions.get(sessionId);
        const row = connectedAgentNowRow(entry, null, distinction);
        return (
          <ConnectedAgentLine
            key={sessionId}
            host={host}
            agent={agent}
            threadId={threadId}
            sessionId={sessionId}
            onOpen={() => onOpen(threadId, row.requestId)}
            openLabel={
              row.primaryAction
                ? phoneSentence(sessionActionParts(row.primaryAction, agent, distinction))
                : undefined
            }
            title={phoneSentence(row.nameParts, { quoteNames: true })}
            detail={phoneSentence(row.detailParts, { quoteNames: false })}
            needsYou={row.needsYou}
            distinction={distinction}
          />
        );
      })}
      {activityRows.map(({ group, row }) => {
        const targetThreadId = row.destination.kind === "task" ? row.destination.threadId : "";
        return (
          <ConnectedAgentLine
            key={`${group.connectionId}:${row.key}`}
            host={host}
            agent={group.agent}
            threadId={targetThreadId}
            sessionId={null}
            onOpen={() => {
              if (targetThreadId) onOpen(targetThreadId);
            }}
            title={phoneSentence([connectedAgentNamePart(group.agent)], { quoteNames: true })}
            detail={row.live ? `${row.text} · Live` : `${row.text} · ${row.timeLabel}`}
          />
        );
      })}
    </View>
  );
}
