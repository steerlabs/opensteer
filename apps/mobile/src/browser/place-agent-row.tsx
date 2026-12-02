import {
  canRespondToRequests,
  phoneSentence,
  threadWatch,
  type HostClient,
  type HostSnapshot,
  type ThreadWatch,
} from "@opensteer/client/host";
import { useHostSelector, useThreadTranscript } from "@opensteer/client/react";
import * as Haptics from "expo-haptics";
import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, space, touchTarget } from "../theme.js";
import { useAgentSessionStop } from "../thread/agent-session-hooks.js";
import { placeSessionLine } from "../thread/agent-session-model.js";
import { taskHeading } from "../thread/task-status.js";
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
  const sharedFromChrome = useHostSelector(
    hostClient,
    (snapshot) => snapshot.tabs.get(tabId)?.sharedByPerson !== undefined,
  );
  const session = useMemo(
    () =>
      placeSessionLine(
        { threads },
        {
          occupants: [{ threadId: agent.threadId, title: agent.title }],
          sharedFromChrome,
          tabId,
        },
      ),
    [agent.threadId, agent.title, sharedFromChrome, tabId, threads],
  );
  const [failed, setFailed] = useState(false);
  const said = failed ? "Couldn’t stop" : standingWords(agent.standing);
  const words =
    agent.connectedAgentName === undefined ? said : `${agent.connectedAgentName} · ${said}`;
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
        <RunStop hostClient={hostClient} onFailed={setFailed} threadId={agent.threadId} />
      ) : session.stop === null ? null : (
        <SessionStop
          hostClient={hostClient}
          label={phoneSentence(session.stopLabelParts)}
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

/**
 * The composer's Stop, in its words: in a conversation it ends only the reply
 * under way; an open task it leaves paused; anything else, its run.
 */
function stopLabel(stops: "reply" | "task" | "run"): string {
  return stops === "reply"
    ? "Stop the reply"
    : stops === "task"
      ? "Pause this task"
      : "Stop this run";
}

/** The two watches stop the same Run alike: the control need not draw again. */
function sameStop(left: ThreadWatch | null, right: ThreadWatch | null): boolean {
  return left?.runId === right?.runId && left?.stopping === right?.stopping;
}

/**
 * The Run an agent's task has under way, while it waits on the person too, with the composer's
 * own Stop; nothing once there is no Run to stop. A Stop belongs to the Run it was pressed for,
 * and one that is refused says so in the row.
 */
function RunStop(props: {
  readonly hostClient: HostClient;
  readonly onFailed: (failed: boolean) => void;
  readonly threadId: string;
}): ReactNode {
  const { hostClient, onFailed, threadId } = props;
  const transcript = useThreadTranscript(hostClient, threadId);
  const selectWatch = useCallback(
    (snapshot: HostSnapshot): ThreadWatch | null => {
      const thread = snapshot.threads.find(({ id }) => id === threadId);
      return thread === undefined
        ? null
        : threadWatch({
            entries: transcript.entries,
            runQueue: transcript.runQueue,
            thread,
            waitingRequests: snapshot.waitingRequests,
          });
    },
    [threadId, transcript],
  );
  const watch = useHostSelector(hostClient, selectWatch, sameStop);
  const selectStops = useCallback(
    (snapshot: HostSnapshot): string => {
      const thread = snapshot.threads.find(({ id }) => id === threadId);
      if (thread === undefined || thread.purpose === "voice") return stopLabel("reply");
      return stopLabel(taskHeading(snapshot, threadId)?.open === true ? "task" : "run");
    },
    [threadId],
  );
  const label = useHostSelector(hostClient, selectStops);
  const canRespond = useHostSelector(hostClient, canRespondToRequests);
  const [stop, setStop] = useState<{ readonly runId: string; readonly failed: boolean } | null>(
    null,
  );
  const runId = watch?.runId ?? null;
  const pressed = stop !== null && stop.runId === runId ? stop : null;
  const busy = (pressed !== null && !pressed.failed) || watch?.stopping === true;
  if (runId === null) return null;
  const onStop = () => {
    if (busy || !canRespond) return;
    setStop({ failed: false, runId });
    onFailed(false);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
    hostClient
      .stopRun(threadId)
      .then(() => setStop((current) => (current?.runId === runId ? null : current)))
      .catch(() => {
        setStop((current) => (current?.runId === runId ? { failed: true, runId } : current));
        onFailed(true);
      });
  };
  return (
    <ComposerAction busy={busy} disabled={!canRespond} kind="stop" label={label} onPress={onStop} />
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
