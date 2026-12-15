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
import { View } from "react-native";
import Animated from "react-native-reanimated";
import type { ThreadDraftStore } from "../client/thread-drafts.js";
import { enter } from "../ui/motion.js";
import { useReduceMotion } from "../ui/reduce-motion.js";
import { TaskMark } from "../ui/task-mark.js";
import { waitingQuestion } from "./docked-requests.js";
import { CommandRequestCard } from "./command-request-card.js";
import type { OpenAccountSignIn } from "../screens/use-account-sign-in.js";
import { QuestionRequestCard } from "./question-card.js";
import { RequestCard } from "./request-card.js";
import { RequestSource } from "./request-tray.js";
import { useThreadMutation } from "./thread-mutation-registry.js";

/**
 * What the work a Thread handed out is waiting on its reader for, asked by one
 * of its tasks or by anything working inside one. It sits above the composer
 * without joining it: typing there still talks to this Thread, so a task's
 * question is answered here by choosing, and answered as that task's — through
 * the task's own mutation gate, so a message still sending there blocks it.
 * The task that asks heads the card; the card's tray has every corner rounded.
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
  const reduceMotion = useReduceMotion();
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
    <Animated.View {...(reduceMotion ? {} : { entering: enter })} key={surface.request.id}>
      <QuestionCard
        canRespond={props.canRespond}
        deploymentId={props.deploymentId}
        drafts={props.drafts}
        hostClient={props.hostClient}
        {...(source === null
          ? {}
          : {
              lead: (
                <RequestSource
                  mark={<TaskMark mark={threadMark(source.id, snapshot)} size={16} />}
                  onOpen={() => props.onOpenTask(source.id)}
                  title={source.title}
                />
              ),
            })}
        surface={surface}
        userId={props.user.id}
      />
    </Animated.View>
  );
}

/** A question answered as the Thread that asked it, through that Thread's mutation gate. */
export function QuestionCard(props: {
  readonly onSignIn?: OpenAccountSignIn;
  readonly canRespond: boolean;
  readonly deploymentId: string;
  readonly drafts: ThreadDraftStore;
  readonly hostClient: HostClient;
  /** Off where voice says what else is waiting in its own words. */
  readonly showQueue?: boolean;
  /** Off in the asking subagent's own view, which already is the asker. */
  readonly asker?: boolean;
  /** The task that is asking, at the head of the card. */
  readonly lead?: ReactNode;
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
    ...(props.lead === undefined ? {} : { lead: props.lead }),
    surface: props.surface,
  };
  const command = commandRequestView(props.surface.request);
  return (
    <View>
      {/* No composer here takes its typed answer, so the card holds the field. */}
      {command ? (
        <CommandRequestCard
          deploymentId={props.deploymentId}
          onSignIn={props.onSignIn}
          disabled={!props.canRespond || props.surface.denied !== null}
          hostClient={props.hostClient}
          key={props.surface.request.id}
          {...(props.lead === undefined ? {} : { lead: props.lead })}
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
