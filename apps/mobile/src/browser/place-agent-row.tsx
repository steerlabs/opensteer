import {
  canRespondToRequests,
  connectedAgentDistinctions,
  phoneSentence,
  agentActionParts,
  taskWorkView,
  threadActivity,
  threadStopTarget,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useConnectedAgents, useHostSelector, useThreadTranscript } from "@opensteer/client/react";
import type { AgentConnectionId, WorkOwner } from "@opensteer/core";
import * as Haptics from "expo-haptics";
import { memo, useCallback, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, space, touchTarget } from "../theme.js";
import { ComposerAction } from "../ui/composer-action.js";
import { AppText } from "../ui/primitives.js";
import { AgentMarks } from "./agent-marks.js";
import { standingWords, type StandingAgent } from "./place-agents.js";

/**
 * One task or connected agent in the tab: its mark, its name and what it is doing here, which
 * open its conversation or the agent's own view, and its Stop. A connected agent's Stop refuses
 * everything it asks until the person resumes it, as Stop in its own view does.
 */
export const PlaceAgentRow = memo(function PlaceAgentRow(props: {
  readonly agent: StandingAgent;
  readonly hostClient: HostClient;
  readonly onOpen: (owner: WorkOwner) => void;
  readonly tabId: string;
}): ReactNode {
  const { agent, hostClient } = props;
  const [failed, setFailed] = useState(false);
  const said = failed ? "Couldn’t stop" : standingWords(agent.standing);
  // Two connected agents with one name are told apart by the word the list of agents uses.
  const { connections } = useConnectedAgents(agent.kind === "agent" ? hostClient : null);
  const distinction =
    agent.kind === "agent"
      ? (connectedAgentDistinctions(connections ?? []).get(agent.owner.connectionId) ?? null)
      : null;
  const title = distinction === null ? agent.title : `${agent.title} · ${distinction}`;
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityHint={agent.kind === "task" ? "Opens its task" : "Opens this agent"}
        accessibilityLabel={`${title}, ${said}`}
        accessibilityRole="button"
        onPress={() => props.onOpen(agent.owner)}
        style={({ pressed }) => [styles.open, pressed && styles.pressed]}
      >
        <AgentMarks agents={[agent]} />
        <View style={styles.words}>
          <AppText numberOfLines={2} role="bodyMedium">
            {title}
          </AppText>
          <AppText
            role="secondary"
            style={agent.standing === "needs-you" && !failed ? styles.needsYou : null}
            tone={failed ? "danger" : agent.standing === "acting" ? "soft" : "muted"}
          >
            {said}
          </AppText>
        </View>
      </Pressable>
      {agent.kind === "task" ? (
        <TaskStop hostClient={hostClient} onFailed={setFailed} threadId={agent.owner.threadId} />
      ) : agent.standing === "holding" ? null : (
        <AgentStop
          agent={agent}
          connectionId={agent.owner.connectionId}
          distinction={distinction}
          hostClient={hostClient}
          onFailed={setFailed}
        />
      )}
    </View>
  );
});

/** A connected agent at work here, stopped as its own view's Stop does. */
function AgentStop(props: {
  readonly agent: Extract<StandingAgent, { kind: "agent" }>;
  readonly connectionId: AgentConnectionId;
  readonly distinction: string | null;
  readonly hostClient: HostClient;
  readonly onFailed: (failed: boolean) => void;
}): ReactNode {
  const { agent, connectionId, onFailed } = props;
  const agents = useConnectedAgents(props.hostClient);
  const connection = agents.connections?.find(({ id }) => id === connectionId);
  const busy = agents.pending === connectionId && agents.pendingAction === "stop";
  // A stopped agent does nothing until resumed, in its own view.
  if (connection?.stoppedAt || agents.stop === undefined) return null;
  const stop = agents.stop;
  return (
    <ComposerAction
      busy={busy}
      disabled={false}
      kind="stop"
      label={phoneSentence(
        agentActionParts("work.stop", agent.agent, props.distinction ?? undefined),
      )}
      onPress={() => {
        onFailed(false);
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
        void stop(connectionId).then((stopped) => onFailed(!stopped));
      }}
    />
  );
}

interface StopTarget {
  readonly replyRunId: string | null;
  readonly stopping: boolean;
}

function sameStop(left: StopTarget | null, right: StopTarget | null): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.replyRunId === right.replyRunId &&
      left.stopping === right.stopping)
  );
}

function TaskStop(props: {
  readonly hostClient: HostClient;
  readonly onFailed: (failed: boolean) => void;
  readonly threadId: string;
}): ReactNode {
  const { hostClient, onFailed, threadId } = props;
  const { entries, runQueue } = useThreadTranscript(hostClient, threadId);
  const selectStop = useCallback(
    (snapshot: HostSnapshot): StopTarget | null => {
      const thread = snapshot.threads.find(({ id }) => id === threadId);
      if (!thread) return null;
      const run = threadStopTarget({ runQueue, thread });
      const reply = thread.purpose === "voice";
      if (run === null && (reply || !taskWorkView(thread).stoppable)) return null;
      return {
        replyRunId: reply ? (run?.id ?? null) : null,
        stopping: threadActivity({ entries, runQueue, thread }) === "stopping",
      };
    },
    [entries, runQueue, threadId],
  );
  const target = useHostSelector(hostClient, selectStop, sameStop);
  const canRespond = useHostSelector(hostClient, canRespondToRequests);
  const [lastStop, setLastStop] = useState<{ readonly replyRunId: string | null } | null>(null);
  if (target === null) return null;
  const { replyRunId } = target;
  const busy = lastStop?.replyRunId === replyRunId || target.stopping;
  const onStop = () => {
    if (busy || !canRespond) return;
    const attempt = { replyRunId };
    setLastStop(attempt);
    onFailed(false);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
    const stopped =
      replyRunId === null
        ? hostClient.stopTask(threadId)
        : hostClient.stopRun(threadId, replyRunId);
    void stopped
      .catch(() => onFailed(true))
      .finally(() => {
        setLastStop((current) => (current === attempt ? null : current));
      });
  };
  return (
    <ComposerAction
      busy={busy}
      disabled={!canRespond}
      kind="stop"
      label={replyRunId === null ? "Stop the task" : "Stop the reply"}
      onPress={onStop}
    />
  );
}

const styles = StyleSheet.create({
  needsYou: { color: color.amber },
  // The row's own press and its Stop, side by side; the press is the whole row up to Stop.
  open: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[12],
    minWidth: 0,
    paddingHorizontal: space[8],
    paddingVertical: space[8],
  },
  pressed: { backgroundColor: color.surfacePressed },
  row: {
    alignItems: "center",
    borderColor: color.line,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[4],
    minHeight: touchTarget + space[12],
  },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
