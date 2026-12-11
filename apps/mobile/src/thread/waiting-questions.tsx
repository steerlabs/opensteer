import { commandRequestView, threadMark, assignmentTitle } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import {
  isQuestionRequest,
  requestScope,
  waitingRequestPresentationSource,
  waitingRequestSource,
  type HostClient,
  type SurfaceModel,
} from "@opensteer/client/host";
import { requestOrigin, type AuthenticatedUser, type WaitingRequest } from "@opensteer/core";
import { useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import type { ThreadDraftStore } from "../client/thread-drafts.js";
import { color, space } from "../theme.js";
import { appear } from "../ui/motion.js";
import { AppText } from "../ui/primitives.js";
import { TaskMark } from "../ui/task-mark.js";
import { Symbol } from "../ui/symbol.js";
import { waitingQuestion } from "./docked-requests.js";
import { CommandRequestCard } from "./command-request-card.js";
import { QuestionRequestCard } from "./question-card.js";
import { RequestCard } from "./request-card.js";
import { useThreadMutation } from "./thread-mutation-registry.js";

/**
 * What the work a Thread handed out is waiting on its reader for, asked by one
 * of its tasks or by anything working inside one. It sits above the composer
 * without joining it: typing there still talks to this Thread, so a task's
 * question is answered here by choosing, and answered as that task's — through
 * the task's own mutation gate, so a message still sending there blocks it.
 */
export function WaitingQuestions(props: {
  readonly canRespond: boolean;
  readonly deploymentId: string;
  readonly drafts: ThreadDraftStore;
  readonly hostClient: HostClient;
  readonly onOpenTask: (threadId: string) => void;
  /** No composer stands here to dock what this Thread itself asks, so this does. */
  readonly ownQuestions?: boolean;
  readonly threadId: string;
  readonly user: AuthenticatedUser;
  readonly waitingRequests: readonly WaitingRequest[];
}): ReactNode {
  const snapshot = useHostSelector(props.hostClient, (snapshot) => snapshot);
  const { threads } = snapshot;
  const question = useMemo(
    () =>
      waitingQuestion(props.waitingRequests, props.threadId, props.user, {
        own: props.ownQuestions === true,
      }),
    [props.ownQuestions, props.threadId, props.user, props.waitingRequests],
  );
  if (question === null) return null;
  const { surface, waiting: focused } = question;
  const task = focused ? waitingRequestSource(focused, props.threadId) : null;
  const worker = focused ? waitingRequestPresentationSource(focused, props.threadId) : null;
  const source =
    worker ??
    (task ? { id: task.workerThread.id, title: assignmentTitle(task, { threads }) } : null);
  return (
    <Animated.View entering={appear} style={styles.question}>
      {source === null ? null : (
        <Pressable
          accessibilityHint="Opens the task that is asking"
          accessibilityRole="link"
          hitSlop={space[8]}
          onPress={() => props.onOpenTask(source.id)}
          style={styles.source}
        >
          <TaskMark mark={threadMark(source.id, snapshot)} size={16} />
          {/* Which task is asking, in the quiet ink: the card under it is the call to act. */}
          <AppText numberOfLines={1} role="caption" style={styles.sourceTitle} tone="muted">
            {source.title}
          </AppText>
          <Symbol name="chevron.right" size={11} tint={color.muted} />
        </Pressable>
      )}
      <QuestionCard
        canRespond={props.canRespond}
        deploymentId={props.deploymentId}
        drafts={props.drafts}
        hostClient={props.hostClient}
        key={surface.request.id}
        surface={surface}
        userId={props.user.id}
      />
    </Animated.View>
  );
}

/** A question answered as the Thread that asked it, through that Thread's mutation gate. */
export function QuestionCard(props: {
  readonly canRespond: boolean;
  readonly deploymentId: string;
  readonly drafts: ThreadDraftStore;
  readonly hostClient: HostClient;
  /** Off where voice says what else is waiting in its own words. */
  readonly showQueue?: boolean;
  /** Off in the asking subagent's own view, which already is the asker. */
  readonly asker?: boolean;
  readonly surface: SurfaceModel;
  readonly title?: string | undefined;
  readonly userId: string;
}): ReactNode {
  // A task's answer waits on its task's own mutations; an agent's or the Home's, on its own.
  const { gate } = useThreadMutation({
    deploymentId: props.deploymentId,
    threadId: requestScope(requestOrigin(props.surface.request)),
    userId: props.userId,
  });
  const shared = {
    canRespond: props.canRespond,
    canStartResponse: () => props.canRespond,
    deploymentId: props.deploymentId,
    disabledReason: null,
    highlighted: false,
    hostClient: props.hostClient,
    mutationGate: gate,
    ...(props.showQueue === undefined ? {} : { showQueue: props.showQueue }),
    ...(props.asker === undefined ? {} : { asker: props.asker }),
    surface: props.surface,
  };
  const command = commandRequestView(props.surface.request);
  return (
    <View>
      {/* No composer here takes its typed answer, so the card holds the field. */}
      {command ? (
        <CommandRequestCard
          deploymentId={props.deploymentId}
          disabled={!props.canRespond || props.surface.denied !== null}
          hostClient={props.hostClient}
          key={props.surface.request.id}
          request={props.surface.request}
          view={command}
        />
      ) : isQuestionRequest(props.surface.request) && props.surface.denied === null ? (
        <QuestionRequestCard
          {...shared}
          composer={null}
          key={props.surface.request.id}
          title={props.title}
        />
      ) : (
        <RequestCard {...shared} onPresent={() => undefined} onSettle={() => undefined} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  question: { gap: space[6] },
  source: {
    alignItems: "center",
    alignSelf: "flex-start",
    flexDirection: "row",
    gap: space[4],
    paddingHorizontal: space[4],
  },
  sourceTitle: { flexShrink: 1 },
});
