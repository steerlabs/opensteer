import { useThreadTranscript } from "@opensteer/client/react";
import { classifyClientFailure, isMissingClientResource } from "@opensteer/client/connections";
import { presentClientIssue } from "@opensteer/client/feedback";
import { TranscriptImageContext } from "@opensteer/client/react";
import {
  conversationActivityTurn,
  formatClockTime,
  groupTranscriptEntries,
  visibleTranscript,
  withoutOwnAssignment,
  type HostClient,
  type TabDestination,
} from "@opensteer/client/host";
import { useHostSnapshot, useThreadInputQueue } from "@opensteer/client/react";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useOpenPlace } from "../tabs/viewer-open.js";
import { color, space } from "../theme.js";
import { TranscriptHostClientContext } from "../thread/attachment-views.js";
import { PlaceRow, placeRowInset } from "../thread/place-row.js";
import { useReplyPlaces, type ReplyTurn } from "../thread/reply-places.js";
import { ConversationSteps } from "../thread/transcript.js";
import { AgentEngine, threadEngine } from "../thread/agent-mark.js";
import { AgentGround } from "../thread/agent-ground.js";
import { AgentMemoryContext } from "../thread/subagent-rows.js";
import { TaskScopeContext, type TaskScope } from "../thread/task-line.js";
import { AppText, Notice } from "../ui/primitives.js";
import { useContentInsets } from "../ui/pane.js";
import { useGutter } from "../ui/screen.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { UnavailableState } from "../ui/unavailable-state.js";
import { ActionLine } from "../ui/action-line.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { useConnectionReady, useShowsLive } from "../ui/connection-live.js";
import { useAttachedHost } from "./deployment-gate.js";
import { ConnectionSheetGate, DeploymentSheetGate } from "./sheet-gate.js";

export type ConversationActivityScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly threadId: string;
  /** The reply to show, by its turn's key. Absent, the reply under way or else the latest. */
  readonly turnKey?: string | undefined;
  readonly messageId?: string | undefined;
  /** A Run a link named, found once the transcript around its first message is loaded. */
  readonly runId?: string | undefined;
  readonly anchorMessageId?: string | undefined;
}>;

/**
 * Run details: what one of Opensteer's replies did on the way to it, opened
 * on purpose from the reply's menu or the reply under way, with the pages and
 * apps it used.
 *
 * It reads the reply from the live transcript rather than taking its steps as
 * a route parameter, so a reply still being written keeps adding to it here.
 */
export function ConversationActivityScreen(props: ConversationActivityScreenProps): ReactNode {
  const { anchorMessageId, deploymentId, runId, threadId, turnKey } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={activitySheetTitle} />;
  return (
    <ReplyActivity
      messageId={props.route.params.messageId ?? null}
      deploymentId={deploymentId}
      hostClient={hostClient}
      run={runId && anchorMessageId ? { anchorMessageId, runId } : null}
      threadId={threadId}
      turnKey={turnKey ?? null}
    />
  );
}

type RunLoad = "loading" | "loaded" | "unavailable" | "failed";

/**
 * A Run a link named may be from long ago: the conversation is held while
 * this sheet is open, and when the Run is not among what is loaded, the
 * window around its first message is read before deciding it is gone.
 */
function useRunLoad(
  hostClient: HostClient,
  threadId: string,
  run: { readonly anchorMessageId: string; readonly runId: string } | null,
  found: boolean,
  synchronized: boolean,
): { readonly state: RunLoad; readonly retry: () => void } {
  const [state, setState] = useState<RunLoad>(run === null || found ? "loaded" : "loading");
  const [attempt, setAttempt] = useState(0);
  const foundNow = useRef(found);
  foundNow.current = found;
  const anchor = run?.anchorMessageId ?? null;
  useEffect(() => {
    if (!synchronized || anchor === null || foundNow.current) return;
    let current = true;
    setState("loading");
    hostClient.loadEarlierTranscript(threadId, { throughItemId: anchor }).then(
      // A newer read superseded this one before it landed: offer to try again rather than claiming it loaded.
      (landed) => current && setState(landed ? "loaded" : "failed"),
      // Gone or not the reader's is a fact about the run; anything else may pass.
      (error: unknown) =>
        current &&
        setState(isMissingClientResource(classifyClientFailure(error)) ? "unavailable" : "failed"),
    );
    return () => {
      current = false;
    };
  }, [anchor, attempt, hostClient, synchronized, threadId]);
  return { state, retry: () => setAttempt((count) => count + 1) };
}

function ReplyActivity(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly threadId: string;
  readonly turnKey: string | null;
  readonly messageId: string | null;
  readonly run: { readonly anchorMessageId: string; readonly runId: string } | null;
}): ReactNode {
  const { deploymentId, hostClient, run, threadId, turnKey } = props;
  const navigation = useNavigation();
  const { snapshot } = useHostSnapshot(hostClient);
  const queue = useThreadInputQueue(hostClient, threadId);
  const thread = snapshot.threads.find(({ id }) => id === threadId) ?? null;
  const { entries, synchronized } = useThreadTranscript(hostClient, threadId);
  const inputQueuePaused = thread?.inputQueuePaused ?? false;
  const chat = thread?.chat === true;
  // The conversation's own turns, so a key its rows hand over finds its reply.
  const groups = useMemo(
    () =>
      groupTranscriptEntries(
        withoutOwnAssignment(
          visibleTranscript(entries ?? [], queue, { conversation: true }),
          threadId,
        ),
        { chat, inputQueuePaused },
      ),
    [chat, entries, inputQueuePaused, queue, threadId],
  );
  const activity = useMemo(
    () =>
      conversationActivityTurn(
        groups,
        run !== null
          ? { kind: "run", runId: run.runId }
          : turnKey === null
            ? { kind: "latest" }
            : { key: turnKey, kind: "turn" },
      ),
    [groups, run, turnKey],
  );
  const load = useRunLoad(hostClient, threadId, run, activity !== null, synchronized);
  const environment = snapshot.environments.find(({ id }) => id === thread?.environmentId);
  const engine = threadEngine(snapshot, threadId);
  const ready = useConnectionReady(hostClient.connection);
  const live = useShowsLive(hostClient.connection) && environment?.status === "connected";
  // A step, a page and a helper each open over the conversation, never over this sheet: the
  // sheet closes first, so closing what opened returns to the conversation.
  const openStep = useCallback(
    (entryId: string) => {
      navigation.goBack();
      navigation.dispatch(StackActions.push("ThreadStep", { deploymentId, entryId, threadId }));
    },
    [deploymentId, navigation, threadId],
  );
  const focused = useIsFocused();
  const scope = useMemo<TaskScope>(
    () => ({
      focused,
      hostClient,
      threadId,
      onOpenSubagent: (parentThreadId: string, nodeId: string) => {
        navigation.goBack();
        navigation.dispatch(
          StackActions.push("Subagent", { deploymentId, nodeId, threadId: parentThreadId }),
        );
      },
      onViewWork: (workerThreadId: string) => {
        navigation.goBack();
        navigation.dispatch(
          StackActions.push("Thread", { deploymentId, threadId: workerThreadId }),
        );
      },
    }),
    [deploymentId, focused, hostClient, navigation, threadId],
  );
  const memory = useRef(new Map<string, boolean>()).current;
  const leave = useCallback(() => navigation.goBack(), [navigation]);
  const openPlace = useOpenPlace(deploymentId, threadId, leave);

  // Not among what this phone holds, and nothing can be read to find it until it reconnects.
  if (activity === null && !synchronized && !ready)
    return (
      <ConnectionSheetGate
        connection={hostClient.connection}
        missing="These run details aren't saved on this phone, so they need a connection to open."
        title={activitySheetTitle}
      />
    );
  if (activity === null && run !== null) {
    return load.state === "loading" ? (
      <Frame status={null}>
        <PlaceholderRows count={2} />
      </Frame>
    ) : load.state === "failed" ? (
      <Frame status={null}>
        <ActionLine
          line={{
            key: "run-failed",
            text: presentClientIssue({ code: "read-failed", resource: "these run details" }).title,
            tone: "muted",
            link: { label: "Try again", onPress: load.retry },
          }}
        />
      </Frame>
    ) : (
      <View style={styles.sheet}>
        <SheetBar onClose={() => navigation.goBack()} title={activitySheetTitle} />
        <UnavailableState />
      </View>
    );
  }
  if (activity === null) {
    return turnKey === null ? (
      <Frame status={null}>
        <AppText role="secondary" tone="muted">
          Nothing yet.
        </AppText>
      </Frame>
    ) : (
      <Unavailable detail="That reply is no longer loaded. Open the conversation again to see it." />
    );
  }
  return (
    <TranscriptImageContext value={{ client: hostClient, threadId }}>
      <TaskScopeContext value={scope}>
        <AgentEngine value={engine}>
          <AgentGround value={color.surfaceElevated}>
            <AgentMemoryContext value={memory}>
              <TranscriptHostClientContext value={hostClient}>
                <Frame
                  status={
                    activity.live
                      ? "Now"
                      : activity.reply === null
                        ? null
                        : formatClockTime(activity.reply.createdAt)
                  }
                >
                  <UsedPlaces hostClient={hostClient} onOpen={openPlace} turn={activity.turn} />
                  {activity.steps.length === 0 ? (
                    <AppText role="secondary" tone="muted">
                      {activity.live ? "Nothing yet." : "Opensteer answered without any steps."}
                    </AppText>
                  ) : (
                    <ConversationSteps
                      reveal={props.messageId}
                      entries={activity.steps}
                      highlightRequestId={null}
                      live={live}
                      onOpenStep={openStep}
                      turn={activity.turn}
                    />
                  )}
                </Frame>
              </TranscriptHostClientContext>
            </AgentMemoryContext>
          </AgentGround>
        </AgentEngine>
      </TaskScopeContext>
    </TranscriptImageContext>
  );
}

/** What the reply used, listed here rather than behind its pill: this is already a sheet. */
function UsedPlaces(props: {
  readonly hostClient: HostClient;
  readonly onOpen: (destination: TabDestination) => void;
  readonly turn: ReplyTurn;
}): ReactNode {
  const places = useReplyPlaces(props.hostClient, props.turn);
  return places.length === 0 ? null : (
    <View style={styles.places}>
      {places.map((place) => (
        <PlaceRow
          hostClient={props.hostClient}
          key={place.key}
          onOpen={props.onOpen}
          place={place}
        />
      ))}
    </View>
  );
}

/** The sheet's name in its bar; when the reply was is the line under it. */
const activitySheetTitle = "Run details";

/**
 * The reply's steps under the sheet's bar. The bar is the list's held first child, so the steps
 * scroll beneath it and the list stays the sheet's own child, which iOS sizes to each detent.
 */
function Frame(props: { readonly children: ReactNode; readonly status: string | null }): ReactNode {
  const navigation = useNavigation();
  const insets = useContentInsets();
  const gutter = useGutter();
  return (
    <ScrollView stickyHeaderIndices={[0]} style={styles.sheet}>
      <SheetBar
        detail={props.status}
        onClose={() => navigation.goBack()}
        title={activitySheetTitle}
      />
      <View
        style={[
          styles.content,
          {
            paddingBottom: insets.bottom + space[24],
            paddingLeft: gutter + insets.left,
            paddingRight: gutter + insets.right,
          },
        ]}
      >
        {props.children}
      </View>
    </ScrollView>
  );
}

function Unavailable(props: { readonly detail: string }): ReactNode {
  const navigation = useNavigation();
  return (
    <View style={styles.sheet}>
      <SheetBar onClose={() => navigation.goBack()} title={activitySheetTitle} />
      <View style={styles.unavailable}>
        <Notice detail={props.detail} title="These run details can't be shown" tone="neutral" />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { gap: space[16], paddingTop: space[8] },
  places: { marginHorizontal: -placeRowInset },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
  unavailable: { flex: 1, justifyContent: "center", padding: space[24] },
});
