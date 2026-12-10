import {
  canRespondToRequests,
  connectedAgentDistinctions,
  phoneSentence,
  sessionActionParts,
  taskWorkView,
  threadActivity,
  threadStopTarget,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useConnectedAgents, useHostSelector, useThreadTranscript } from "@opensteer/client/react";
import * as Haptics from "expo-haptics";
import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, space, touchTarget } from "../theme.js";
import { useAgentSessionStop } from "../thread/agent-session-hooks.js";
import { placeSessionLine } from "../thread/agent-session-model.js";
import { ComposerAction } from "../ui/composer-action.js";
import { AppText } from "../ui/primitives.js";
import { AgentMarks } from "./agent-marks.js";
import { standingWords, type StandingAgent } from "./place-agents.js";

const selectThreads = (snapshot: HostSnapshot) => snapshot.threads;

/**
 * One agent in the tab: its mark, its task and what it is doing here, which open its task, and
 * the Stop its task has. A connected agent's own work has no Run, so its Stop ends its session.
 */
export const PlaceAgentRow = memo(function PlaceAgentRow(props: {
  readonly agent: StandingAgent;
  readonly hostClient: HostClient;
  readonly onOpen: (threadId: string) => void;
  readonly tabId: string;
}): ReactNode {
  const { agent, hostClient, tabId } = props;
  const threads = useHostSelector(hostClient, selectThreads);
  const session = useMemo(
    () =>
      placeSessionLine(
        { threads },
        {
          occupants: [{ threadId: agent.threadId, title: agent.title }],
          tabId,
        },
      ),
    [agent.threadId, agent.title, tabId, threads],
  );
  // Two connected agents with one name are told apart by the word the list of agents uses.
  const { connections } = useConnectedAgents(hostClient);
  const connectionId = threads.find(({ id }) => id === agent.threadId)?.externalWork?.connection.id;
  const distinction = useMemo(
    () =>
      connectionId === undefined
        ? undefined
        : connectedAgentDistinctions(connections ?? []).get(connectionId),
    [connectionId, connections],
  );
  const [failed, setFailed] = useState(false);
  const said = failed ? "Couldn’t stop" : standingWords(agent.standing);
  const who =
    agent.connectedAgentName === undefined
      ? undefined
      : [agent.connectedAgentName, distinction].filter(Boolean).join(" · ");
  const words = who === undefined ? said : `${who} · ${said}`;
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityHint="Opens its task"
        accessibilityLabel={`${agent.title}, ${words}`}
        accessibilityRole="button"
        onPress={() => props.onOpen(agent.threadId)}
        style={({ pressed }) => [styles.open, pressed && styles.pressed]}
      >
        <AgentMarks agents={[agent]} />
        <View style={styles.words}>
          <AppText numberOfLines={2} role="bodyMedium">
            {agent.title}
          </AppText>
          <AppText
            role="secondary"
            style={agent.standing === "needs-you" && !failed ? styles.needsYou : null}
            tone={failed ? "danger" : agent.standing === "acting" ? "soft" : "muted"}
          >
            {words}
          </AppText>
        </View>
      </Pressable>
      {session === null ? (
        <TaskStop hostClient={hostClient} onFailed={setFailed} threadId={agent.threadId} />
      ) : session.stop === null ? null : (
        <SessionStop
          hostClient={hostClient}
          label={phoneSentence(
            distinction
              ? sessionActionParts("work.stop", session.agent, distinction)
              : session.stopLabelParts,
          )}
          sessionId={session.stop.sessionId}
          threadId={session.threadId}
        />
      )}
    </View>
  );
});

/** A connected agent's session, ended by the same Stop its task has. */
function SessionStop(props: {
  readonly hostClient: HostClient;
  readonly label: string;
  readonly sessionId: string;
  readonly threadId: string;
}): ReactNode {
  const stop = useAgentSessionStop(props.hostClient, props.threadId, props.sessionId);
  return (
    <ComposerAction
      busy={stop.running}
      disabled={false}
      kind="stop"
      label={props.label}
      onPress={() => void stop.run()}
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
