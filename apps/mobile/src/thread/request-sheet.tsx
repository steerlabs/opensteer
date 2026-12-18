import { useAccessRequest } from "@opensteer/client/react";
import { AccessReceipt } from "./access-receipt.js";
import { accessCopy, accessProposal } from "@opensteer/client/access";
import { agentAskAnswers } from "@opensteer/client/host";
import { TranscriptImageContext, useThreadTranscript } from "@opensteer/client/react";
import { setPhoneDisplayAccess } from "@opensteer/client/integrations";
import { classifyClientFailure, isMissingClientResource } from "@opensteer/client/connections";
import type { ClientReadState } from "@opensteer/client/reads";
import {
  browserAccessChoices,
  browserAccessGrantable,
  browserAccessHomeChoice,
  browserAccessInitialName,
  browserAccessInitialSelection,
  browserAccessResponse,
  browserSiteLabel,
  canRespondToRequests,
  cardChoiceLabel,
  cardUseConsent,
  cardUseEmpty,
  cardUseNoCard,
  chromeCandidateDetail,
  deriveSurface,
  fullAccessDeclineLabel,
  fullAccessRequestBody,
  isQuestionRequest,
  threadPlacementOptions,
  requestedSignIn,
  passwordSignInAccountList,
  passwordSignInAllowRemembers,
  passwordSignInConsent,
  passwordSignInExpiry,
  passwordSignInAddLogin,
  passwordSignInNoAccount,
  passwordSignInOtherAccounts,
  passwordSignInPrivacy,
  passwordsSavedOn,
  type BrowserAccessSelection,
  type HostClient,
  type HostSnapshot,
  type PasswordSignInAccount,
  type PasswordSignInAccountGroup,
  type RequestAsker,
  type SurfaceModel,
  readAskWithNoTask,
  requestScope,
  unwrapRpcResult,
} from "@opensteer/client/host";
import { computerAppAccessApproval, computerUseAccessLabel } from "@opensteer/client/integrations";
import { isPluginRequest } from "@opensteer/client/plugins";
import { PluginElicitationMessage, PluginRequestBody } from "./plugin-request-body.js";
import { useScreenShowing } from "./screen-showing.js";
import { useHostSelector, useHostSnapshot } from "@opensteer/client/react";
import {
  answeredQuestion,
  isPhoneDisplayDefinitionId,
  requestAgentProposedDetail,
  requestAgentProposedLabel,
  requestOptionDeclines,
  requestOrigin,
  type BrowserSourceId,
  type Request,
  type RequestFormField,
  type RequestOption,
  type RequestPayload,
  type TabId,
} from "@opensteer/core";
import {
  isDevicePolicyCapability,
  type CardChoice,
  type MachineSummary,
  type PasswordSignInCard,
} from "@opensteer/protocol";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type TextInputProps,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  ChromeChoice,
  ChromeChoices,
  useChromeInspection,
} from "../browser/chrome-sign-in-parts.js";
import { useComputerAppApproval } from "../computers/computer-app-approval.js";
import { useHereDeviceId } from "../computers/here-device.js";
import { HomeMenu } from "../screens/profile-home-menu.js";
import { ConnectionSheetGate, DeploymentSheetGate } from "../screens/sheet-gate.js";
import { useShowTab } from "../tabs/viewer-open.js";
import {
  placementSignIn,
  useAccountSignInStep,
  type AccountSignInOutcome,
} from "../screens/use-account-sign-in.js";
import { color, controlFontScaleLimit, radius, space, touchTarget, type } from "../theme.js";
import { useMobileClient, useMobileState } from "../ui/mobile-client-context.js";
import { AppText, Chip, monoFontFamily, Notice, StatusDot } from "../ui/primitives.js";
import { UnavailableState } from "../ui/unavailable-state.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { readLine, useScreenRead } from "../ui/client-feedback.js";
import { useConnectionReady } from "../ui/connection-live.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { Symbol } from "../ui/symbol.js";
import { AnswerPill, AnswerRow } from "./answer-pill.js";
import { TranscriptHostClientContext } from "./attachment-views.js";
import { AnsweredQuestionView } from "./answered-question.js";
import { requestTitle, requestTitleLine } from "./docked-requests.js";
import { answerDeviceAccessRequest, turnOnDeviceAccess } from "@opensteer/client/computers";
import { PausedTaskBody, UnifiedRequestBody } from "./unified-request-body.js";
import { AskerByline, useRequestAsker } from "./asker-byline.js";
import {
  approvalMenuOptions,
  confirmHighRisk,
  requestCardAnswers,
  requestOptionLabel,
  threadTakesDenialReason,
} from "./request-answers.js";
import { NativeMenu } from "./composer-menu.js";
import {
  requestAnswerMaxLength,
  requestDraftValues,
  requestFieldMode,
  requestFormAnswers,
  requestFormProgress,
  requestFormProgressLabel,
  sameRequestResponse,
  toggleRequestChoice,
  withRequestDraftValues,
  type RequestFormDraft,
} from "./request-form-model.js";
import { answeredInAPage, RequestPageLink } from "./request-page-link.js";
import { updateRequestSession, type RequestSession } from "./request-session.js";
import { signInAvailability, signInStatus } from "./request-sign-in-status.js";
import { useThreadMutation } from "./thread-mutation-registry.js";
import type { ThreadMutationGate } from "./thread-mutation-gate.js";
import { useRequestResponse, type RequestResponder } from "./use-request-response.js";
import { QuestionCard } from "./waiting-questions.js";
import { AddressSentence, AddressText } from "../ui/address-text.js";
import { plainSentence, sentence } from "../ui/sentence-parts.js";
import { isAddress } from "../ui/address-words.js";

/** The sheet's name in its bar; a Request's own title is said whole in its content. */
const requestSheetTitle = "Request";

/** A native answer in English: the same word for a refusal on every kind of Request. */

export type RequestSheetScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  /** Answers pinned under a long request, which only a single-height sheet can hold. */
  readonly full?: boolean;
  /** "Don't Allow and say why": the sheet takes the reason instead. */
  readonly reason?: boolean;
  /** Opened from a link: a settled Request is shown as it ended rather than closed. */
  readonly opened?: "reference";
  readonly requestId: string;
  /** The task that asked; absent for an ask no task made (the Home's own, or an agent's). */
  readonly threadId?: string;
}>;

/** The route names a Request and nothing else: what it asks is read from the Host. */
export function RequestSheetScreen(props: RequestSheetScreenProps): ReactNode {
  const navigation = useNavigation();
  const { deploymentId, opened, reason, requestId, threadId } = props.route.params;
  const { selection } = useMobileState();
  // The same computer, still attaching: its content arrives in this place.
  if (selection.deploymentId === deploymentId && selection.hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={requestSheetTitle} />;
  if (selection.deploymentId !== deploymentId || selection.hostClient === null) {
    return <Gone onClose={() => navigation.goBack()} />;
  }
  // An ask no task made: one a link named may have ended long ago, so it is read by itself;
  // otherwise it is read from the waiting list.
  if (threadId === undefined && opened === "reference")
    return (
      <ReferencedAsk
        deploymentId={deploymentId}
        hostClient={selection.hostClient}
        key={`${deploymentId}:${requestId}`}
        requestId={requestId}
      />
    );
  if (threadId === undefined)
    return (
      <WaitingRequestSheet
        deploymentId={deploymentId}
        hostClient={selection.hostClient}
        key={`${deploymentId}:${requestId}`}
        reason={reason === true}
        requestId={requestId}
      />
    );
  if (opened === "reference")
    return (
      <ReferencedRequest
        deploymentId={deploymentId}
        hostClient={selection.hostClient}
        key={`${deploymentId}:${requestId}`}
        requestId={requestId}
        threadId={threadId}
      />
    );
  return (
    <SubscribedRequestSheet
      deploymentId={deploymentId}
      hostClient={selection.hostClient}
      key={`${deploymentId}:${requestId}`}
      reason={reason === true}
      requestId={requestId}
      threadId={threadId}
    />
  );
}

/** A command disappears from the live list before its result can be shown. Keep
 * this sheet for a short access receipt, never for a second answer. */
function useAccessSheet(pending: Request | null) {
  const access = useRef(false);
  useEffect(() => {
    if (pending) access.current = !!pending.command && !!accessProposal(pending.command);
  }, [pending]);
  return !pending && access.current;
}

function AccessAnswerSheet(props: {
  readonly hostClient: HostClient;
  readonly requestId: string;
  readonly threadId?: string;
  readonly deploymentId: string;
  readonly onClose: () => void;
}): ReactNode {
  const { hostClient, threadId, requestId, onClose } = props;
  const read = useScreenRead(hostClient, {
    key: `settled:${requestId}`,
    label: "this request",
    read: () =>
      threadId
        ? hostClient.readRequest(threadId, requestId)
        : readAskWithNoTask(hostClient, requestId),
  });
  return read.data && read.data.status !== "pending" ? (
    <SettledRequest {...props} open={null} request={read.data} />
  ) : (
    <ReferenceReadState hostClient={hostClient} onClose={onClose} read={read} />
  );
}

function SubscribedRequestSheet(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly reason: boolean;
  readonly requestId: string;
  readonly threadId: string;
}): ReactNode {
  const navigation = useNavigation();
  const { snapshot } = useHostSnapshot(props.hostClient);
  const { requestId, threadId } = props;
  const transcript = useThreadTranscript(props.hostClient, threadId, useScreenShowing());
  const pending =
    transcript.requests.find(({ id, status }) => id === requestId && status === "pending") ?? null;
  const reviewing =
    !transcript.synchronized ||
    transcript.pendingRequestIds?.includes(requestId) ||
    transcript.moreRequests;
  useEffect(() => {
    if (
      !transcript.synchronized ||
      pending ||
      transcript.pendingRequestIds?.includes(requestId) ||
      !transcript.moreRequests
    )
      return;
    void props.hostClient.loadMoreOverlays(threadId, "requests").catch(() => undefined);
  }, [
    pending,
    props.hostClient,
    requestId,
    threadId,
    transcript.moreRequests,
    transcript.pendingRequestIds,
    transcript.synchronized,
  ]);
  // Admitted and gone can both ask to close; only the sheet itself may go back.
  const close = useRef(() => undefined as void);
  close.current = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  const showAnswer = useAccessSheet(pending);
  useEffect(() => {
    if (!reviewing && pending === null && !showAnswer) close.current();
  }, [reviewing, pending === null, showAnswer]);
  if (!reviewing && showAnswer)
    return <AccessAnswerSheet {...props} onClose={() => close.current()} />;
  if (pending === null || snapshot.user === null)
    return reviewing ? (
      <RequestAwaited hostClient={props.hostClient} onClose={() => close.current()}>
        <ActivityIndicator color={color.muted} />
      </RequestAwaited>
    ) : null;
  return (
    <SheetForRequest
      {...props}
      canRespond={transcript.synchronized && canRespondToRequests(snapshot)}
      machines={snapshot.machines}
      onClose={() => close.current()}
      surface={deriveSurface([pending], snapshot.user)}
      userId={snapshot.user.id}
    />
  );
}

const selectTasksRead = (snapshot: HostSnapshot) => snapshot.tasks !== null;

/**
 * An ask no task made, as the waiting list holds it: the Home's own, or a connected agent's
 * opened on its own. It closes once answered here or elsewhere; until the Home is read it waits.
 */
function WaitingRequestSheet(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly reason: boolean;
  readonly requestId: string;
}): ReactNode {
  const navigation = useNavigation();
  const { snapshot } = useHostSnapshot(props.hostClient);
  const { requestId } = props;
  const pending =
    snapshot.waitingRequests.find(({ request }) => request.id === requestId)?.request ?? null;
  const reviewing = !selectTasksRead(snapshot);
  const close = useRef(() => undefined as void);
  close.current = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  const showAnswer = useAccessSheet(pending);
  useEffect(() => {
    if (!reviewing && pending === null && !showAnswer) close.current();
  }, [reviewing, pending === null, showAnswer]);
  if (!reviewing && showAnswer)
    return <AccessAnswerSheet {...props} onClose={() => close.current()} />;
  if (pending === null || snapshot.user === null)
    return reviewing ? (
      <RequestAwaited hostClient={props.hostClient} onClose={() => close.current()}>
        <ActivityIndicator color={color.muted} />
      </RequestAwaited>
    ) : null;
  return (
    <SheetForRequest
      {...props}
      canRespond={canRespondToRequests(snapshot)}
      machines={snapshot.machines}
      onClose={() => close.current()}
      surface={deriveSurface([pending], snapshot.user)}
      userId={snapshot.user.id}
    />
  );
}

/**
 * A Request a link named, which may have been settled long ago. One still
 * waiting opens as any approval does, and closes once answered; one that has
 * ended shows what it asked and how it ended, and answers nothing. Absence is
 * decided only once the Host has been asked for exactly this Request.
 */
function ReferencedRequest(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly requestId: string;
  readonly threadId: string;
}): ReactNode {
  const { deploymentId, hostClient, requestId, threadId } = props;
  const navigation = useNavigation();
  // The conversation's Requests stay live while it is open, so an answer given here shows.
  const transcript = useThreadTranscript(hostClient, threadId, useScreenShowing());
  const held = transcript.requests.find(({ id }) => id === requestId) ?? null;
  // Absent or not the reader's is an answer (null); only a lost answer is retried.
  const read = useScreenRead(hostClient, {
    key: `request:${threadId}:${requestId}`,
    label: "this request",
    read: () =>
      hostClient.readRequest(threadId, requestId).catch((error: unknown) => {
        if (isMissingClientResource(classifyClientFailure(error))) return null;
        throw error;
      }),
  });
  const request = held ?? read.data;
  if (request?.status === "pending")
    return (
      <SubscribedRequestSheet
        deploymentId={deploymentId}
        hostClient={hostClient}
        reason={false}
        requestId={requestId}
        threadId={threadId}
      />
    );
  if (request !== null)
    return (
      <SettledRequest
        deploymentId={deploymentId}
        hostClient={hostClient}
        onClose={() => navigation.goBack()}
        open={{
          label: "Open task",
          onPress: () => {
            navigation.goBack();
            navigation.dispatch(StackActions.push("Thread", { deploymentId, threadId, requestId }));
          },
        }}
        request={request}
      />
    );
  return (
    <ReferenceReadState hostClient={hostClient} onClose={() => navigation.goBack()} read={read} />
  );
}

/**
 * An ask no task made (a connected agent's own, or the Home's) that a link named, read by itself
 * (`readAskWithNoTask`). One still waiting opens as the waiting list's does; one that has ended
 * shows how it ended, and an agent's opens that agent's view.
 */
function ReferencedAsk(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly requestId: string;
}): ReactNode {
  const { deploymentId, hostClient, requestId } = props;
  const navigation = useNavigation();
  const read = useScreenRead(hostClient, {
    key: `request:${requestId}`,
    label: "this request",
    read: () => readAskWithNoTask(hostClient, requestId),
  });
  const request = read.data;
  if (request?.status === "pending")
    return (
      <WaitingRequestSheet
        deploymentId={deploymentId}
        hostClient={hostClient}
        reason={false}
        requestId={requestId}
      />
    );
  if (request) {
    const origin = requestOrigin(request);
    return (
      <SettledRequest
        deploymentId={deploymentId}
        hostClient={hostClient}
        onClose={() => navigation.goBack()}
        open={
          origin.kind === "agent"
            ? {
                label: "Open agent",
                onPress: () => {
                  navigation.goBack();
                  navigation.dispatch(
                    StackActions.push("AgentView", {
                      deploymentId,
                      connectionId: origin.connectionId,
                    }),
                  );
                },
              }
            : null
        }
        request={request}
      />
    );
  }
  return (
    <ReferenceReadState hostClient={hostClient} onClose={() => navigation.goBack()} read={read} />
  );
}

/** A linked Request's read while it has given none: failed, still reading, or gone. */
function ReferenceReadState(props: {
  readonly hostClient: HostClient;
  readonly onClose: () => void;
  readonly read: ClientReadState<unknown> & { readonly refresh: () => void };
}): ReactNode {
  const { read } = props;
  if (read.status === "failed") {
    const line = readLine(read, read.refresh);
    return (
      <Framed onClose={props.onClose}>
        <View style={styles.gone}>{line === null ? null : <ActionLine line={line} />}</View>
      </Framed>
    );
  }
  if (read.status !== "ready")
    return (
      <RequestAwaited hostClient={props.hostClient} onClose={props.onClose}>
        <PlaceholderRows count={2} />
      </RequestAwaited>
    );
  return (
    <Framed onClose={props.onClose}>
      <UnavailableState />
    </Framed>
  );
}

const settledWords: Record<Request["status"], string> = {
  pending: "Waiting for an answer",
  fulfilled: "Answered",
  declined: "Declined",
  withdrawn: "Withdrawn",
  cancelled: "Cancelled",
};

/**
 * A Request as it ended, read only: what it asked and how it was settled, and the way to where it
 * was asked (its task, or its agent's view), if any.
 */
function SettledRequest(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly onClose: () => void;
  readonly open: { readonly label: string; readonly onPress: () => void } | null;
  readonly request: Request;
}): ReactNode {
  const { request } = props;
  const { card } = useAccessRequest(props.hostClient, request);
  const question = answeredQuestion(request);
  const [open, setOpen] = useState(true);
  return (
    <ScrollView stickyHeaderIndices={[0]} style={styles.referenced}>
      <SheetBar onClose={props.onClose} title={requestSheetTitle} />
      <View style={styles.settled}>
        {card?.result ? (
          <AccessReceipt deploymentId={props.deploymentId} card={card} />
        ) : question && request.resolvedAt ? (
          <TranscriptHostClientContext value={props.hostClient}>
            <TranscriptImageContext
              value={{ client: props.hostClient, threadId: request.originatingThreadId }}
            >
              <AnsweredQuestionView
                answeredAt={request.resolvedAt}
                onToggle={() => setOpen(!open)}
                open={open}
                question={question}
                title={requestTitleLine(request)}
              />
            </TranscriptImageContext>
          </TranscriptHostClientContext>
        ) : (
          <>
            <View style={styles.settledHead}>
              <Symbol name="hand.raised" size={18} tint={color.muted} />
              <AppText role="caption" tone="muted">
                {settledWords[request.status]}
              </AppText>
            </View>
            <AppText role="title">{requestTitleLine(request)}</AppText>
          </>
        )}
        {props.open ? (
          <AnswerRow>
            <AnswerPill label={props.open.label} onPress={props.open.onPress} tone="secondary" />
          </AnswerRow>
        ) : null}
      </View>
    </ScrollView>
  );
}

/** The Thread's own gate and draft, as the composer holds them, from a sibling route. */
function SheetForRequest(props: {
  readonly canRespond: boolean;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly machines: readonly MachineSummary[];
  readonly onClose: () => void;
  readonly reason: boolean;
  readonly surface: SurfaceModel | null;
  readonly userId: string;
}): ReactNode {
  const { deploymentId, hostClient, surface, userId } = props;
  const navigation = useNavigation();
  const asker = surface?.request.originatingThreadId ?? null;
  // A task's answer waits on its task's own mutations; an agent's or the Home's, on its own.
  const threadId = surface ? requestScope(requestOrigin(surface.request)) : "";
  // The page a Request is answered in, shown over its task once this sheet has closed.
  const showTab = useShowTab(deploymentId, asker ?? undefined);
  const openPage = (tabId: TabId): void => {
    props.onClose();
    showTab(tabId);
  };
  const { drafts } = useMobileClient();
  const { gate, owner } = useThreadMutation({ deploymentId, threadId, userId });
  const [feedback, setFeedback] = useState<AccountSignInOutcome | null>(null);
  const { signIn, step } = useAccountSignInStep(hostClient, setFeedback, {
    onCloseSheet: props.onClose,
    onOpenPage: openPage,
  });
  const signInFeedback = feedback && (
    <AppText role="caption" tone={feedback.kind === "failed" ? "danger" : "muted"}>
      {feedback.message}
    </AppText>
  );
  const archived = useHostSelector(
    hostClient,
    (snapshot) => snapshot.threads.find(({ id }) => id === threadId)?.status === "archived",
  );
  if (surface === null) return null;
  // Reuse the same cards as the composer. A sign-in started here replaces
  // the sheet's contents, so there is never a second modal over the first.
  if (step && props.canRespond && surface.denied === null) return step;
  if ((surface.request.command || isQuestionRequest(surface.request)) && surface.denied === null)
    return (
      <ScrollView keyboardShouldPersistTaps="handled" stickyHeaderIndices={[0]}>
        <SheetBar onClose={props.onClose} title={requestSheetTitle} />
        <View style={styles.questionSheet}>
          {signInFeedback}
          <RequestPageLink hostClient={hostClient} onOpen={openPage} request={surface.request} />
          <QuestionCard
            canRespond={props.canRespond}
            deploymentId={deploymentId}
            drafts={drafts}
            hostClient={hostClient}
            onSignIn={(input) => {
              setFeedback(null);
              signIn(input);
            }}
            surface={surface}
            userId={userId}
          />
        </View>
      </ScrollView>
    );
  const pendingMessage = owner === "message";
  return (
    <RequestSheetContent
      canRespond={props.canRespond}
      canStartResponse={() => !archived && owner !== "message"}
      disabledReason={
        archived
          ? "This thread is archived."
          : pendingMessage
            ? "Finish sending your message before responding."
            : owner === "settings"
              ? "Updating thread settings…"
              : null
      }
      gate={gate}
      hostClient={hostClient}
      machines={props.machines}
      onClose={props.onClose}
      onOpenPage={openPage}
      reason={props.reason}
      signInFeedback={signInFeedback}
      onOpenAiAccounts={() => {
        setFeedback(null);
        const { settlement } = surface.request;
        const { environments, harnesses } = hostClient.getSnapshot();
        const target =
          settlement &&
          requestedSignIn(threadPlacementOptions(environments, harnesses), settlement);
        // A local import needs the explicit "Use the sign-in on…" choice in Settings.
        if (target && !target.request.useLocalSignIn) {
          signIn({ ...placementSignIn(target.placement), request: target.request });
          return;
        }
        props.onClose();
        navigation.dispatch(StackActions.push("SettingsAI", { deploymentId }));
      }}
      onOpenSubagent={(asker) => {
        props.onClose();
        navigation.dispatch(
          StackActions.push("Subagent", {
            deploymentId,
            nodeId: asker.nodeId,
            threadId: asker.threadId,
          }),
        );
      }}
      surface={surface}
    />
  );
}

function Gone(props: { readonly onClose: () => void }): ReactNode {
  return (
    <Framed onClose={props.onClose}>
      <View style={styles.gone}>
        <Notice
          detail="It belongs to a computer that isn't open here now."
          title="Can’t answer this here"
          tone="neutral"
        />
      </View>
    </Framed>
  );
}

/** A Request still being read; out of its computer's reach, the sheet says what it waits for. */
function RequestAwaited(props: {
  readonly children: ReactNode;
  readonly hostClient: HostClient;
  readonly onClose: () => void;
}): ReactNode {
  if (!useConnectionReady(props.hostClient.connection))
    return (
      <ConnectionSheetGate connection={props.hostClient.connection} title={requestSheetTitle} />
    );
  return (
    <Framed onClose={props.onClose}>
      <View style={styles.gone}>{props.children}</View>
    </Framed>
  );
}

/** The sheet's bar, as every sheet's, over a state of it that is not a list. */
function Framed(props: { readonly children: ReactNode; readonly onClose: () => void }): ReactNode {
  return (
    <View style={styles.referenced}>
      <SheetBar onClose={props.onClose} title={requestSheetTitle} />
      {props.children}
    </View>
  );
}

/**
 * Everything too large to answer on the card, in the form every sheet in the app
 * takes. The list is the sheet's direct child, because iOS sizes that list to
 * each detent; its bar is a sticky row in it rather than a sibling. Send, where
 * the sheet takes words or a form, is its own button under them, and the list
 * keeps it above the keyboard. Only a long request pins answers under the list,
 * and the route gives that one a single height.
 */
export function RequestSheetContent(props: {
  readonly canRespond: boolean;
  readonly canStartResponse: () => boolean;
  readonly disabledReason: string | null;
  readonly gate: ThreadMutationGate;
  readonly hostClient: HostClient;
  readonly machines: readonly MachineSummary[];
  readonly onClose: () => void;
  readonly reason: boolean;
  readonly signInFeedback?: ReactNode;
  /** Opens sign-in for this account or Settings to choose another one. */
  readonly onOpenAiAccounts?: () => void;
  /** Opens the asking subagent's own view, where it can be answered too. */
  readonly onOpenSubagent?: (asker: RequestAsker) => void;
  /** Opens the page a Request is answered in: the sheet closes and the tab is shown. */
  readonly onOpenPage?: (tabId: TabId) => void;
  readonly surface: SurfaceModel;
}): ReactNode {
  const { surface } = props;
  const { request } = surface;
  const { presentation } = request;
  const asker = useRequestAsker(props.hostClient, request);
  const insets = useSafeAreaInsets();
  const computerApproval = useComputerAppApproval(props.hostClient);
  const close = (): void => {
    computerApproval.close();
    props.onClose();
  };
  const responder = useRequestResponse({
    canRespond: props.canRespond,
    canStartResponse: props.canStartResponse,
    gate: props.gate,
    hostClient: props.hostClient,
    onAdmitted: close,
    surface,
  });
  const { session } = responder;
  const answers = requestCardAnswers(request, surface.denied !== null);
  const title = requestTitle(request);
  // The sheet's own safe area at each side, as iPhone Duo's vertical bar takes one; the
  // gutter stands inside it.
  const sides = { marginLeft: insets.left, marginRight: insets.right };
  // The agent's reason is labelled as the agent's in the password body below.
  const detail =
    request.presentation.detail === undefined ||
    request.presentation.detail === "" ||
    request.payload.kind === "browser.password-sign-in"
      ? null
      : request.presentation.detail;
  // While an answer is in flight the busy control already says so, and where.
  const blocked = session.pendingId === null ? props.disabledReason : null;
  // "Say why" comes from the card's menu by route, or from this sheet's own.
  const [askingWhy, setAskingWhy] = useState(props.reason);
  const reasonText = session.reason;
  const decline = answers.kind === "approve" ? answers.decline : null;

  useEffect(() => {
    updateRequestSession(session, { sheetOpen: true });
    return () => updateRequestSession(session, { sheetOpen: false });
  }, [session]);

  // Allowing a Mac app reviews what it may do first, as a step of this sheet: nothing is
  // presented over a sheet. Back ends the review unanswered and returns to the Request.
  if (computerApproval.content !== null)
    return (
      <ApprovalStep onBack={computerApproval.close} onClose={close}>
        <View style={[styles.body, sides]}>
          {computerApproval.title === null ? null : (
            <View accessibilityRole="header">
              <AppText role="title">{computerApproval.title}</AppText>
            </View>
          )}
          {computerApproval.content}
        </View>
      </ApprovalStep>
    );

  const form = presentation.kind === "form" ? presentation.fields : null;
  const formAnswers = form === null ? null : requestFormAnswers(form, session.answers);
  const retryingForm =
    session.failure !== null &&
    formAnswers !== null &&
    session.held !== null &&
    sameRequestResponse(session.held.response, { answers: formAnswers, kind: "form" });
  const canSend = session.pendingId === null;
  const sendForm = (): void => {
    if (formAnswers === null) return;
    Keyboard.dismiss();
    void responder.submit({ answers: formAnswers, kind: "form" }, "form");
  };
  const sendReason = (): void => {
    if (decline === null || reasonText.trim() === "") return;
    Keyboard.dismiss();
    void responder.submit({ kind: "choice", optionId: decline.id, text: reasonText }, "reason");
  };

  const send = askingWhy ? (
    <AnswerPill
      busy={session.pendingId === "reason"}
      disabled={!canSend || reasonText.trim() === ""}
      label="Send"
      onPress={sendReason}
      tone="primary"
    />
  ) : form !== null && surface.denied === null ? (
    <AnswerPill
      busy={session.pendingId === "form"}
      disabled={!canSend || formAnswers === null}
      label={retryingForm ? "Try Again" : "Send"}
      onPress={sendForm}
      tone="primary"
    />
  ) : null;

  const list = (
    <ScrollView
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={[
        styles.content,
        !askingWhy && answers.kind === "approve"
          ? null
          : { paddingBottom: insets.bottom + space[16] },
      ]}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      stickyHeaderIndices={[0]}
      style={styles.sheet}
    >
      {/* The bar holds one line, which a Request's title can outgrow at any text size: the
          title is said once, whole, under it. */}
      <SheetBar onClose={close} title={askingWhy ? "Tell the agent why" : requestSheetTitle} />
      <View style={[styles.body, sides]}>
        {props.signInFeedback}
        {presentation.kind === "choice" && presentation.risk === "high" ? <HighRisk /> : null}
        {askingWhy ? null : (
          <View accessibilityRole="header">
            <AppText role="title" selectable>
              {title}
            </AppText>
          </View>
        )}
        {presentation.agentProposed === true ? (
          <AppText accessibilityHint={requestAgentProposedDetail} role="caption" tone="muted">
            {requestAgentProposedLabel}
          </AppText>
        ) : null}
        {asker === null || props.onOpenSubagent === undefined ? null : (
          <AskerByline
            asker={asker}
            hostClient={props.hostClient}
            onOpen={() => props.onOpenSubagent?.(asker)}
          />
        )}
        {detail === null ? null : request.kind === "plugin.input" ? (
          <PluginElicitationMessage text={detail} />
        ) : (
          <RequestDetail mono={request.kind === "harness.approval"} text={detail} />
        )}
        {askingWhy || props.onOpenPage === undefined || !answeredInAPage(request) ? null : (
          <RequestPageLink
            hostClient={props.hostClient}
            onOpen={props.onOpenPage}
            request={request}
          />
        )}
        {askingWhy ? (
          <>
            <ResponseStatus failure={session.failure} reason={blocked} />
            <TextInput
              accessibilityLabel="Why the agent shouldn’t do this"
              autoFocus
              cursorColor={color.ember}
              maxFontSizeMultiplier={controlFontScaleLimit}
              maxLength={requestAnswerMaxLength}
              multiline
              onChangeText={(reason) => updateRequestSession(session, { reason })}
              placeholder="What should it do instead?"
              placeholderTextColor={color.muted}
              selectionColor={color.ember}
              style={[type.secondary, styles.input]}
              value={reasonText}
            />
          </>
        ) : isPluginRequest(request) && surface.denied === null ? (
          <PluginRequestBody
            canRespond={props.canRespond}
            hostClient={props.hostClient}
            reason={blocked}
            request={request}
            responder={responder}
          />
        ) : (
          <RequestBody
            answers={answers}
            canRespond={props.canRespond}
            computerApproval={computerApproval}
            hostClient={props.hostClient}
            machines={props.machines}
            {...(props.onOpenAiAccounts ? { onOpenAiAccounts: props.onOpenAiAccounts } : {})}
            reason={blocked}
            responder={responder}
            surface={surface}
          />
        )}
        {/* What the sheet commits is its own button under what it asks, never a bar button. */}
        {send === null ? null : <AnswerRow>{send}</AnswerRow>}
      </View>
    </ScrollView>
  );
  if (askingWhy || answers.kind !== "approve") return list;
  // A long approval: the same answers as its card, always in reach under it.
  const more = approvalMenuOptions({
    answers,
    detail,
    onAnswer: (option) => void responder.submit({ kind: "choice", optionId: option.id }, option.id),
    onSayWhy: () => setAskingWhy(true),
    readable: true,
    request,
    takesReason:
      answers.takesReason &&
      threadTakesDenialReason(props.hostClient.getSnapshot(), request.originatingThreadId),
    title,
  });
  return (
    <View style={styles.sheet}>
      {list}
      <View style={[styles.pinned, sides, { paddingBottom: insets.bottom + space[6] }]}>
        <ResponseStatus failure={session.failure} reason={blocked} />
        <AnswerRow
          leading={
            more.length === 0 ? undefined : (
              <NativeMenu accessibilityLabel="More answers" options={more}>
                <View style={styles.moreGlyph}>
                  <Symbol name="ellipsis" size={17} tint={color.textSoft} />
                </View>
              </NativeMenu>
            )
          }
        >
          <AnswerPill
            busy={session.pendingId === answers.decline.id}
            disabled={session.pendingId !== null}
            label={requestOptionLabel(request, answers.decline)}
            onPress={() =>
              void responder.submit(
                { kind: "choice", optionId: answers.decline.id },
                answers.decline.id,
              )
            }
            tone="secondary"
          />
          <AnswerPill
            busy={session.pendingId === answers.allow.id}
            disabled={session.pendingId !== null}
            label={`${requestOptionLabel(request, answers.allow)}${answers.highRisk ? "…" : ""}`}
            onPress={() =>
              answers.highRisk
                ? confirmHighRisk(
                    title,
                    detail,
                    () =>
                      void responder.submit(
                        { kind: "choice", optionId: answers.allow.id },
                        answers.allow.id,
                      ),
                  )
                : void responder.submit(
                    { kind: "choice", optionId: answers.allow.id },
                    answers.allow.id,
                  )
            }
            tone={answers.highRisk ? "danger" : "primary"}
          />
        </AnswerRow>
      </View>
    </View>
  );
}

/**
 * A step of the Request sheet: its bar, with Back to the Request, over what the step asks, which
 * says its own name whole as the Request says its title. Android's back goes back a step too,
 * never out of the sheet.
 */
function ApprovalStep(props: {
  readonly children: ReactNode;
  readonly onBack: () => void;
  readonly onClose: () => void;
}): ReactNode {
  const { onBack } = props;
  const insets = useSafeAreaInsets();
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      onBack();
      return true;
    });
    return () => subscription.remove();
  }, [onBack]);
  return (
    <ScrollView
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + space[16] }]}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      stickyHeaderIndices={[0]}
      style={styles.sheet}
    >
      <SheetBar
        back={{ hint: "Returns to the request without answering", onPress: onBack }}
        onClose={props.onClose}
        title={requestSheetTitle}
      />
      {props.children}
    </ScrollView>
  );
}

function HighRisk(): ReactNode {
  return (
    <View style={styles.highRisk}>
      <Symbol name="exclamationmark.triangle.fill" size={13} tint={color.red} />
      <AppText role="caption" style={styles.highRiskLabel}>
        High risk
      </AppText>
    </View>
  );
}

/** The agent's own words, whole: a decision is not made on a clamped excerpt. */
function RequestDetail(props: { readonly mono: boolean; readonly text: string }): ReactNode {
  if (!props.mono) {
    return (
      <AppText role="secondary" selectable tone="soft">
        {props.text}
      </AppText>
    );
  }
  return (
    <View style={styles.monoDetail}>
      <AppText role="caption" selectable style={styles.monoText}>
        {props.text}
      </AppText>
    </View>
  );
}

/** Why the action beside it cannot run, and what the last attempt came to. */
function ResponseStatus(props: {
  readonly failure: ActionLineValue | null;
  readonly reason: string | null;
}): ReactNode {
  if (props.failure === null && props.reason === null) return null;
  return (
    <View style={styles.status}>
      {props.reason === null ? null : (
        <AppText role="caption" tone="muted">
          {props.reason}
        </AppText>
      )}
      {props.failure === null ? null : <ActionLine line={props.failure} />}
    </View>
  );
}

function RequestBody(props: {
  readonly answers: ReturnType<typeof requestCardAnswers>;
  readonly canRespond: boolean;
  readonly computerApproval: ReturnType<typeof useComputerAppApproval>;
  readonly hostClient: HostClient;
  readonly machines: readonly MachineSummary[];
  readonly onOpenAiAccounts?: () => void;
  readonly reason: string | null;
  readonly responder: RequestResponder;
  readonly surface: SurfaceModel;
}): ReactNode {
  const { canRespond, reason, responder, surface } = props;
  const { request } = surface;
  const { session } = responder;
  const origin = requestOrigin(request);

  if (surface.denied !== null) {
    return (
      <Notice
        detail={
          surface.denied === "administrator"
            ? "A Host administrator has to answer this. It stays open until they do."
            : "The person who started this task has to answer this. It stays open until they do."
        }
        title="Someone else answers this"
        tone="neutral"
      />
    );
  }

  // Its answers are pinned under the sheet's list.
  if (props.answers.kind === "approve") return null;

  const decline = (busyId: string): void =>
    void responder.submit({ kind: "external", value: { decision: "declined" } }, busyId);

  switch (request.presentation.kind) {
    case "choice": {
      const { options, risk } = request.presentation;
      const choose = (option: RequestOption): void => {
        const send = (): void =>
          void responder.submit({ kind: "choice", optionId: option.id }, option.id);
        if (risk === "high" && !requestOptionDeclines(option)) {
          confirmHighRisk(requestTitle(request), request.presentation.detail ?? null, send);
        } else send();
      };
      return (
        <View style={styles.section}>
          <ResponseStatus failure={session.failure} reason={reason} />
          <View style={styles.group}>
            {options.map((option, index) => (
              <ChoiceOptionRow
                busy={session.pendingId === option.id}
                disabled={session.pendingId !== null}
                key={option.id}
                onPress={() => choose(option)}
                option={option}
                separated={index > 0}
              />
            ))}
          </View>
        </View>
      );
    }
    case "form":
      return (
        <>
          <ResponseStatus failure={session.failure} reason={reason} />
          <RequestForm
            answers={session.answers}
            // The draft stays editable while offline; only sending waits.
            disabled={session.pendingId !== null}
            fields={request.presentation.fields}
            onAnswersChange={(answers) => updateRequestSession(session, { answers })}
          />
        </>
      );
    case "external":
      return request.settlement?.subjectKind === "home-auth" ? (
        <View style={styles.section}>
          <PausedTaskBody
            canRespond={canRespond}
            hostClient={props.hostClient}
            onCheckAgain={async (placement) => {
              let read = false;
              await responder.attempt("paused-check", { shareWithAi: false }, async () => {
                unwrapRpcResult(
                  await props.hostClient.rpc["harness.catalog.refresh"]({
                    environmentId: placement.environmentId,
                    harnessInstanceId: placement.harnessInstanceId,
                  }),
                );
                await props.hostClient.refresh();
                read = true;
              });
              return read;
            }}
            onDecline={() => decline("unified-decline")}
            {...(props.onOpenAiAccounts ? { onSignIn: props.onOpenAiAccounts } : {})}
            pendingId={session.pendingId}
            request={request}
            settlement={request.settlement}
          />
          <ResponseStatus failure={session.failure} reason={reason} />
        </View>
      ) : request.settlement?.subjectKind === "device-needs" ? (
        <View style={styles.section}>
          <UnifiedRequestBody
            canRespond={canRespond}
            machines={props.machines}
            {...(props.hostClient.getSnapshot().removedDevices
              ? { removedDevices: props.hostClient.getSnapshot().removedDevices }
              : {})}
            onDecline={() => decline("unified-decline")}
            onTurnOnSwitch={(deviceId, capability) => {
              if (!isDevicePolicyCapability(capability)) return;
              void responder.attempt(`switch:${capability}`, { shareWithAi: false }, async () => {
                await turnOnDeviceAccess(props.hostClient, deviceId, capability);
                responder.admitted();
              });
            }}
            pendingId={session.pendingId}
            request={request}
            settlement={request.settlement}
          />
          <ResponseStatus failure={session.failure} reason={reason} />
        </View>
      ) : request.kind === "machine.full-disk-access" &&
        request.payload.kind === "machine.full-disk-access" ? (
        <View style={styles.section}>
          <Notice
            detail={fullAccessRequestBody(request.payload.machineName)}
            title={`macOS permission needed on ${request.payload.machineName}`}
            tone="neutral"
          />
          <ResponseStatus failure={session.failure} reason={reason} />
          <AnswerRow>
            <AnswerPill
              busy={session.pendingId === "full-disk-access-decline"}
              disabled={session.pendingId !== null}
              label={fullAccessDeclineLabel}
              onPress={() => decline("full-disk-access-decline")}
              tone="secondary"
            />
          </AnswerRow>
        </View>
      ) : request.kind === "computer.app.access" &&
        request.payload.kind === "computer.app.access" ? (
        <ComputerAppAccessBody
          access={request.payload.access}
          canRespond={canRespond}
          definitionId={request.payload.definitionId}
          failure={session.failure}
          machines={props.machines}
          onAllow={() => {
            const { payload } = request;
            if (payload.kind !== "computer.app.access") return;
            const { access, definitionId, deviceId, setupRequestId } = payload;
            void responder.attempt("computer-app-allow", { shareWithAi: true }, async () => {
              if (!isPhoneDisplayDefinitionId(definitionId)) {
                await props.computerApproval.ask(setupRequestId);
                return;
              }
              await setPhoneDisplayAccess(props.hostClient, { access, definitionId, deviceId });
              responder.admitted();
            });
          }}
          onDecline={() => decline("computer-app-decline")}
          pendingId={session.pendingId}
          reason={reason}
          deviceId={request.payload.deviceId}
        />
      ) : request.kind === "device.access" && request.payload.kind === "device.access" ? (
        <DeviceAccessBody
          canRespond={canRespond}
          failure={session.failure}
          onDecline={() => decline("device-access-decline")}
          onTurnOn={() => {
            const { payload } = request;
            if (payload.kind !== "device.access") return;
            void responder.attempt("device-access-allow", { shareWithAi: false }, async () => {
              await answerDeviceAccessRequest(props.hostClient, request, "fulfilled");
              responder.admitted();
            });
          }}
          pendingId={session.pendingId}
          reason={reason}
        />
      ) : request.kind === "browser.access" && request.payload.kind === "browser.access" ? (
        <BrowserAccessBody
          canRespond={canRespond}
          failure={session.failure}
          hostClient={props.hostClient}
          onRespond={(selection, name, home) =>
            void responder.submit(
              browserAccessResponse(selection, name, home),
              selection === null ? "browser-access-decline" : "browser-access-grant",
            )
          }
          pendingId={session.pendingId}
          reason={reason}
          request={request}
          session={session}
        />
      ) : request.kind === "browser.password-sign-in" &&
        request.payload.kind === "browser.password-sign-in" ? (
        <PasswordSignInBody
          canRespond={canRespond}
          hostClient={props.hostClient}
          oneTime={origin.kind === "agent"}
          payload={request.payload}
          reason={reason}
          requestId={request.id}
          responder={responder}
        />
      ) : request.kind === "browser.sign-in" && request.payload.kind === "browser.sign-in" ? (
        <BrowserSignInBody
          canRespond={canRespond}
          hostClient={props.hostClient}
          payload={request.payload}
          reason={reason}
          responder={responder}
        />
      ) : (
        <Notice
          detail="This request needs an action outside the mobile app. Open this thread in Opensteer on a computer for instructions."
          title="Answer this on a computer"
          tone="neutral"
        />
      );
  }
}

/**
 * Which browser profile the person's agents may use, including empty creation.
 * Profiles come from the Host snapshot, never from the agent's words.
 */
function BrowserAccessBody(props: {
  readonly canRespond: boolean;
  readonly failure: ActionLineValue | null;
  readonly hostClient: HostClient;
  readonly onRespond: (
    selection: BrowserAccessSelection | null,
    name: string,
    home: string | null,
  ) => void;
  readonly pendingId: string | null;
  readonly reason: string | null;
  readonly request: Request;
  readonly session: RequestSession;
}): ReactNode {
  const { snapshot } = useHostSnapshot(props.hostClient);
  const { session } = props;
  const { payload } = props.request;
  const suggestion = payload.kind === "browser.access" ? payload.suggestion : null;
  const profiles = snapshot.browserProfiles;
  const selection: BrowserAccessSelection | null =
    session.browserSelection !== undefined
      ? session.browserSelection
      : suggestion
        ? browserAccessInitialSelection(suggestion, profiles)
        : null;
  const name = session.browserName ?? (suggestion ? browserAccessInitialName(suggestion) : "");
  const choices = browserAccessChoices(snapshot);
  const hereId = useHereDeviceId(snapshot.deploymentId ?? "");
  const homes = browserAccessHomeChoice(snapshot, hereId, props.request);
  // The person's pick stands while it is still on offer; the default follows the list.
  const home = homes
    ? (homes.options.find(({ id }) => id === session.browserHome)?.id ?? homes.initial)
    : null;
  const busy = props.pendingId !== null;
  const disabled = busy;
  const choose = (next: BrowserAccessSelection): void => {
    void Haptics.selectionAsync();
    updateRequestSession(session, { browserSelection: next });
  };
  const changeName = (browserName: string): void => updateRequestSession(session, { browserName });
  return (
    <View style={styles.section}>
      <View style={styles.group}>
        {choices.profiles.map((profile, index) => (
          <FormChoiceRow
            description={undefined}
            disabled={busy}
            hint="Choose one"
            key={profile.id}
            label={profile.name}
            mode="one"
            onPress={() => choose({ kind: "existing", profileId: profile.id })}
            selected={selection?.kind === "existing" && selection.profileId === profile.id}
            separated={index > 0}
          />
        ))}
        <FormChoiceRow
          description={undefined}
          disabled={busy}
          hint="Choose one"
          label="New profile"
          mode="one"
          onPress={() => choose({ kind: "new" })}
          selected={selection?.kind === "new"}
          separated={choices.profiles.length > 0}
        />
      </View>
      {selection?.kind === "new" ? (
        <View style={styles.nameField}>
          {homes && home ? (
            <View style={styles.inputWithHome}>
              <ProfileNameInput
                busy={busy}
                onChangeText={changeName}
                style={[styles.inputBeforeHome, busy && styles.disabled]}
                value={name}
              />
              <HomeMenu
                disabled={busy}
                home={home}
                homes={homes}
                onChoose={(browserHome) => updateRequestSession(session, { browserHome })}
              />
            </View>
          ) : (
            <ProfileNameInput
              busy={busy}
              onChangeText={changeName}
              style={[styles.input, busy && styles.disabled]}
              value={name}
            />
          )}
          {choices.nameSuggestions.length > 0 ? (
            <View accessibilityLabel="Suggested names" style={styles.nameSuggestions}>
              {choices.nameSuggestions.map((suggestion) => (
                <Chip
                  accessibilityLabel={`Name it ${suggestion}`}
                  disabled={busy}
                  key={suggestion}
                  label={suggestion}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    changeName(suggestion);
                  }}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
      <AppText role="caption" tone="muted">
        Your agent gets full control of the profile you choose, including every signed-in account,
        cookie and tab in it.
      </AppText>
      <ResponseStatus failure={props.failure} reason={props.reason} />
      <AnswerRow>
        <AnswerPill
          busy={props.pendingId === "browser-access-decline"}
          disabled={disabled}
          label={agentAskAnswers.notNow}
          onPress={() => props.onRespond(null, name, null)}
          tone="secondary"
        />
        <AnswerPill
          busy={props.pendingId === "browser-access-grant"}
          disabled={disabled || !browserAccessGrantable(selection, name, profiles)}
          label={selection?.kind === "new" ? "Create and allow" : agentAskAnswers.allow}
          onPress={() => props.onRespond(selection, name, home)}
          tone="primary"
        />
      </AnswerRow>
    </View>
  );
}

function ProfileNameInput(props: {
  readonly busy: boolean;
  readonly onChangeText: (name: string) => void;
  readonly style: TextInputProps["style"];
  readonly value: string;
}): ReactNode {
  return (
    <TextInput
      accessibilityLabel="Profile name"
      autoCapitalize="words"
      cursorColor={color.ember}
      editable={!props.busy}
      maxFontSizeMultiplier={controlFontScaleLimit}
      maxLength={120}
      onChangeText={props.onChangeText}
      placeholder="Personal, Work, Finance…"
      placeholderTextColor={color.muted}
      selectionColor={color.ember}
      style={[type.secondary, props.style]}
      value={props.value}
    />
  );
}

/**
 * An agent wants one site signed in, in its live browser, with the person's
 * own Chrome sign-in. The body says whose sign-in, who gets to use it, and
 * whether Chrome can supply it now; every problem names its one fix, and the
 * Request stays open until Chrome can answer.
 */
function BrowserSignInBody(props: {
  readonly canRespond: boolean;
  readonly hostClient: HostClient;
  readonly payload: Extract<RequestPayload, { kind: "browser.sign-in" }>;
  readonly reason: string | null;
  readonly responder: RequestResponder;
}): ReactNode {
  const { responder } = props;
  const { session } = responder;
  const { site } = props.payload;
  const domain = browserSiteLabel(site);
  const live = useChromeInspection(props.hostClient, site, props.canRespond);
  const availability = signInAvailability(live.inspection);
  const choices = availability?.kind === "choices" ? availability.choices : [];
  const selected =
    choices.length === 1
      ? choices[0]
      : choices.find((choice) => choice.sourceId === session.chosenSourceId);
  const candidates = live.inspection?.candidates ?? [];
  const supportsSkip = live.inspection?.supportsSkip === true;
  const busy = session.pendingId !== null;
  const status = signInStatus({
    allowed: session.allowed,
    availability,
    error: live.error,
    site,
    supportsSkip,
  });
  const allow = (sourceId: BrowserSourceId): void =>
    void responder.respondSignIn({ decision: "allow", sourceId }, "browser-sign-in-allow");
  const title = typeof status.title === "string" ? [status.title] : status.title;
  const skip = (): void =>
    void responder.respondSignIn({ decision: "skip" }, "browser-sign-in-skip");
  const offerSkip =
    supportsSkip &&
    (session.allowed !== null ||
      availability?.kind === "no-chrome" ||
      availability?.kind === "problem" ||
      (selected !== undefined && !selected.online));
  return (
    <View style={styles.section}>
      <AddressSentence
        parts={[
          ...sentence`Your agent wants to use your ${domain} sign-in from `,
          `${selected?.name ?? "Chrome"}.`,
        ]}
        role="secondary"
      />
      <AddressSentence
        parts={sentence`Your agent will be able to use ${domain} as you.`}
        role="caption"
        tone="soft"
      />
      <View
        accessibilityLiveRegion="polite"
        accessible
        accessibilityLabel={
          status.detail === null
            ? plainSentence(title)
            : `${plainSentence(title)}. ${plainSentence(status.detail)}`
        }
        style={styles.signInStatus}
      >
        <View style={styles.signInStatusHead}>
          <StatusDot live={status.live} tone={status.tone} />
          <AddressSentence parts={title} role="secondaryMedium" style={styles.shrink} />
        </View>
        {status.detail === null ? null : (
          <AddressSentence parts={status.detail} role="caption" tone="soft" />
        )}
      </View>
      {candidates.length > 1 ? (
        <ChromeChoices>
          {candidates.map((candidate) => (
            <ChromeChoice
              checked={selected?.sourceId === candidate.sourceId}
              detail={chromeCandidateDetail(candidate, site)}
              disabled={busy || !choices.some((choice) => choice.sourceId === candidate.sourceId)}
              key={candidate.sourceId}
              label={candidate.name}
              onPress={() =>
                updateRequestSession(session, {
                  allowed: null,
                  chosenSourceId: candidate.sourceId,
                })
              }
            />
          ))}
        </ChromeChoices>
      ) : null}
      <ResponseStatus failure={session.failure} reason={props.reason} />
      <AnswerRow>
        <AnswerPill
          busy={session.pendingId === "browser-sign-in-decline"}
          disabled={busy}
          label={agentAskAnswers.notNow}
          onPress={() =>
            void responder.respondSignIn({ decision: "decline" }, "browser-sign-in-decline")
          }
          tone="secondary"
        />
        {offerSkip ? (
          <AnswerPill
            busy={session.pendingId === "browser-sign-in-skip"}
            disabled={busy}
            label="Sign in another way"
            onPress={skip}
            tone="primary"
          />
        ) : session.allowed === null ? (
          <AnswerPill
            busy={session.pendingId === "browser-sign-in-allow"}
            disabled={busy || selected === undefined}
            label={agentAskAnswers.allow}
            onPress={() => {
              if (selected !== undefined) allow(selected.sourceId);
            }}
            tone="primary"
          />
        ) : null}
      </AnswerRow>
      <AppText role="caption" tone="muted">
        Opensteer’s browser can’t use passkeys, so a site that asks for one, or ties a sign-in to
        one device, may still ask your agent to sign in.
      </AppText>
    </View>
  );
}

/** Often enough that the expiry never lags its deadline by more than a moment. */
const expiryTickMs = 5_000;

function PasswordSignInBody(props: {
  readonly canRespond: boolean;
  readonly oneTime: boolean;
  readonly hostClient: HostClient;
  readonly payload: Extract<RequestPayload, { kind: "browser.password-sign-in" }>;
  readonly reason: string | null;
  readonly requestId: string;
  readonly responder: RequestResponder;
}): ReactNode {
  const { canRespond, hostClient, oneTime, requestId, responder } = props;
  const declineText = agentAskAnswers.notNow;
  const { session } = responder;
  const [now, setNow] = useState(() => new Date());
  const [query, setQuery] = useState("");
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [otherAccountsExpanded, setOtherAccountsExpanded] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), expiryTickMs);
    return () => clearInterval(timer);
  }, []);
  // Retained through an outage and read again on recovery; the card is the one copy answers use.
  const passwordCard = useScreenRead(hostClient, {
    key: `password-sign-in:${requestId}`,
    label: "this sign-in",
    read: () => hostClient.rpc["browser.password-sign-in.get"]({ requestId }).then(unwrapRpcResult),
  });
  useEffect(() => {
    if (passwordCard.data) updateRequestSession(session, { passwordCard: passwordCard.data });
  }, [passwordCard.data, session]);
  const cardLine =
    session.passwordCard === null ? readLine(passwordCard, passwordCard.refresh) : null;
  if (props.payload.credential === "card") {
    return (
      <CardUseBody
        canRespond={canRespond}
        chosenId={chosenId}
        now={now}
        onChoose={setChosenId}
        cardLine={cardLine}
        payload={props.payload}
        reason={props.reason}
        responder={responder}
      />
    );
  }
  const card = session.passwordCard;
  const accounts = card?.stage === "approval" ? card.accounts : [];
  const chosen = accounts.length === 1 ? accounts[0] : accounts.find(({ id }) => id === chosenId);
  const groups = passwordSignInAccountList(accounts, query);
  // Asked with nothing saved on the Mac: the sheet says so and offers only Not now.
  const nothingSaved = card?.stage === "approval" && accounts.length === 0;
  const disabled =
    session.pendingId !== null || Date.parse(props.payload.expiresAt) <= now.getTime();
  const renderGroups = (list: readonly PasswordSignInAccountGroup[]): ReactNode =>
    list.map((group, index) => (
      <View key={group.host ?? index} style={styles.accounts}>
        {group.host === null ? null : (
          <AddressText role="caption" tone="muted" value={group.host} />
        )}
        <View style={styles.group}>
          {group.rows.map(({ account, detail }, row) => (
            <FormChoiceRow
              accessibilityLabel={`Sign in as ${account.username}${group.host ? ` · ${group.host}` : ""}${detail ? ` · ${detail}` : ""}`}
              description={detail ?? undefined}
              disabled={disabled}
              hint="Choose one"
              key={account.id}
              label={account.username}
              {...(isAddress(account.username) ? { addressIn: "label" as const } : {})}
              mode="one"
              onPress={() => setChosenId(account.id)}
              selected={chosen?.id === account.id}
              separated={row > 0}
            />
          ))}
        </View>
      </View>
    ));
  const approve = (account: PasswordSignInAccount, remember: boolean): void =>
    void responder.respondPassword({ account, remember });
  return (
    <View style={styles.section}>
      {nothingSaved ? (
        <AppText role="secondary">
          {passwordSignInNoAccount(props.payload.site, props.payload.computerName)}
        </AppText>
      ) : (
        <AppText role="secondary" tone="soft">
          {chosen
            ? passwordSignInConsent(props.payload.site, chosen.username)
            : passwordSignInPrivacy(props.payload.site)}
        </AppText>
      )}
      <View>
        <AppText role="caption" tone="muted">
          Agent’s reason
        </AppText>
        <AppText role="secondary" selectable>
          {props.payload.reason}
        </AppText>
      </View>
      {/* A phone keeps no passwords: name the Mac whose saved login this is. */}
      {nothingSaved ? null : (
        <AppText role="secondary" tone="soft">
          {passwordsSavedOn(props.payload.computerName)}
        </AppText>
      )}
      {accounts.length > 8 ? (
        <TextInput
          accessibilityLabel="Filter accounts"
          autoCapitalize="none"
          cursorColor={color.ember}
          maxFontSizeMultiplier={controlFontScaleLimit}
          onChangeText={setQuery}
          placeholder="Filter accounts"
          placeholderTextColor={color.muted}
          selectionColor={color.ember}
          style={[type.secondary, styles.input]}
          value={query}
        />
      ) : null}
      {renderGroups(groups.primary)}
      {groups.others.length > 0 ? (
        <>
          <Pressable
            accessibilityRole="button"
            onPress={() => setOtherAccountsExpanded((expanded) => !expanded)}
            style={styles.textAction}
          >
            <AppText role="secondary" tone="soft">
              {passwordSignInOtherAccounts(
                props.payload.site,
                groups.others.reduce((count, group) => count + group.rows.length, 0),
              )}
            </AppText>
          </Pressable>
          {otherAccountsExpanded || query.trim() !== "" ? renderGroups(groups.others) : null}
        </>
      ) : null}
      {nothingSaved ? (
        <AppText role="secondary" tone="soft">
          {passwordSignInAddLogin(props.payload.site, props.payload.computerName)}
        </AppText>
      ) : null}
      {/* Gone has no time left on it: it says so, never beside a time it expires in. */}
      {card?.stage === "gone" ? (
        <AppText role="secondary">This sign-in is no longer running.</AppText>
      ) : null}
      {!oneTime && chosen && card?.stage === "approval" ? (
        <AppText role="caption" tone="muted">
          {passwordSignInAllowRemembers(chosen.username)}
        </AppText>
      ) : null}
      {card?.stage === "gone" ? null : (
        <AppText role="caption" tone="muted">
          {passwordSignInExpiry(props.payload.expiresAt, now)}
        </AppText>
      )}
      <ResponseStatus failure={session.failure ?? cardLine} reason={props.reason} />
      <AnswerRow>
        <AnswerPill
          accessibilityLabel={declineText}
          busy={session.pendingId === "password-sign-in-decline"}
          disabled={disabled}
          label={declineText}
          onPress={() => void responder.respondPassword()}
          tone="secondary"
        />
        {chosen && card?.stage === "approval" ? (
          <>
            <AnswerPill
              busy={session.pendingId === "password-once"}
              disabled={disabled}
              label={oneTime ? agentAskAnswers.allow : "Only this time"}
              onPress={() => approve(chosen, false)}
              tone={oneTime ? "primary" : "secondary"}
            />
            {!oneTime ? (
              <AnswerPill
                busy={session.pendingId === "password-allow"}
                disabled={disabled}
                label={agentAskAnswers.allow}
                onPress={() => approve(chosen, true)}
                tone="primary"
              />
            ) : null}
          </>
        ) : null}
      </AnswerRow>
    </View>
  );
}

function CardUseBody(props: {
  readonly canRespond: boolean;
  readonly chosenId: string | null;
  readonly now: Date;
  readonly onChoose: (id: string) => void;
  readonly payload: Extract<RequestPayload, { kind: "browser.password-sign-in" }>;
  readonly reason: string | null;
  readonly responder: RequestResponder;
  /** Why the card's details are missing, once their read gave up. */
  readonly cardLine: ActionLineValue | null;
}): ReactNode {
  const { responder } = props;
  const { session } = responder;
  const card: PasswordSignInCard | null = session.passwordCard;
  const cards = card?.stage === "card-approval" ? card.cards : [];
  const chosen: CardChoice | undefined =
    cards.length === 1 ? cards[0] : cards.find(({ id }) => id === props.chosenId);
  const locked = session.pendingId !== null;
  const expired = Date.parse(props.payload.expiresAt) <= props.now.getTime();
  // An ended card use says only what is true now: no deadline it no longer has.
  const gone = card?.stage === "gone";
  // Asked with no card saved on the Mac: the sheet says so and offers only Not now.
  const nothingSaved = card?.stage === "card-approval" && cards.length === 0;
  return (
    <View style={styles.section}>
      {gone ? null : nothingSaved ? (
        <AppText role="secondary">{cardUseNoCard(props.payload.computerName)}</AppText>
      ) : (
        <AppText role="secondary" tone="soft">
          {cardUseConsent(props.payload.site, props.payload.expiresAt)}
        </AppText>
      )}
      <View>
        <AppText role="caption" tone="muted">
          Agent’s reason
        </AppText>
        <AppText role="secondary">{props.payload.reason}</AppText>
      </View>
      {nothingSaved ? null : (
        <AppText role="secondary" tone="soft">
          {passwordsSavedOn(props.payload.computerName)}
        </AppText>
      )}
      {cards.length > 0 ? (
        <View style={styles.group}>
          {cards.map((choice, index) => (
            <FormChoiceRow
              description={undefined}
              disabled={locked || expired}
              hint="Choose one"
              key={choice.id}
              label={cardChoiceLabel(choice)}
              mode="one"
              onPress={() => props.onChoose(choice.id)}
              selected={chosen?.id === choice.id}
              separated={index > 0}
            />
          ))}
        </View>
      ) : null}
      {nothingSaved ? (
        <AppText role="secondary" tone="soft">
          {cardUseEmpty(props.payload.computerName)}
        </AppText>
      ) : null}
      {card?.stage === "gone" ? (
        <AppText role="secondary">This card use is no longer running.</AppText>
      ) : (
        <AppText role="caption" tone="muted">
          {passwordSignInExpiry(props.payload.expiresAt, props.now)}
        </AppText>
      )}
      <ResponseStatus failure={session.failure ?? props.cardLine} reason={props.reason} />
      <AnswerRow>
        <AnswerPill
          disabled={locked}
          label={agentAskAnswers.notNow}
          onPress={() => void responder.respondPassword()}
          tone="secondary"
        />
        {chosen ? (
          <AnswerPill
            disabled={locked || expired}
            label={agentAskAnswers.allow}
            onPress={() => void responder.respondPassword({ account: chosen, remember: false })}
            tone="primary"
          />
        ) : null}
      </AnswerRow>
    </View>
  );
}

/**
 * An agent asked to use an app on a Mac, or the whole screen of a phone.
 * Mac approval happens there; phone access can be allowed here.
 */
function ComputerAppAccessBody(props: {
  readonly access: "read" | "read-write";
  readonly canRespond: boolean;
  readonly definitionId: "android-phone" | "iphone-screen" | "macos-app";
  readonly failure: ActionLineValue | null;
  readonly machines: readonly MachineSummary[];
  readonly onAllow: () => void;
  readonly onDecline: () => void;
  readonly pendingId: string | null;
  readonly reason: string | null;
  readonly deviceId: string;
}): ReactNode {
  // A computer this viewer cannot see is still somewhere; it is just not
  // named. The mobile app is never at the Mac it asks about.
  const approval = computerAppAccessApproval({
    definitionId: props.definitionId,
    machines: props.machines,
    onThatMac: false,
    deviceId: props.deviceId,
  });
  const locked = props.pendingId !== null;
  return (
    <View style={styles.section}>
      <Notice
        detail={`${computerUseAccessLabel[props.access]}. ${approval.detail}`}
        title={approval.approveOn}
        tone="neutral"
      />
      <ResponseStatus failure={props.failure} reason={props.reason} />
      <AnswerRow>
        <AnswerPill
          busy={props.pendingId === "computer-app-decline"}
          disabled={locked}
          label={agentAskAnswers.notNow}
          onPress={props.onDecline}
          tone="secondary"
        />
        <AnswerPill
          busy={props.pendingId === "computer-app-allow"}
          disabled={locked}
          label={accessCopy.always}
          onPress={props.onAllow}
          tone="primary"
        />
      </AnswerRow>
    </View>
  );
}

/** A permission asked for: one capability on one device, allowed here or not now; the Host's words say which. */
function DeviceAccessBody(props: {
  readonly canRespond: boolean;
  readonly failure: ActionLineValue | null;
  readonly onDecline: () => void;
  readonly onTurnOn: () => void;
  readonly pendingId: string | null;
  readonly reason: string | null;
}): ReactNode {
  const locked = props.pendingId !== null;
  return (
    <View style={styles.section}>
      <ResponseStatus failure={props.failure} reason={props.reason} />
      <AnswerRow>
        <AnswerPill
          busy={props.pendingId === "device-access-decline"}
          disabled={locked}
          label={agentAskAnswers.notNow}
          onPress={props.onDecline}
          tone="secondary"
        />
        <AnswerPill
          busy={props.pendingId === "device-access-allow"}
          disabled={locked}
          label={accessCopy.always}
          onPress={props.onTurnOn}
          tone="primary"
        />
      </AnswerRow>
    </View>
  );
}

/** One named decision. The tap is the answer, so the row says so to a screen reader. */
function ChoiceOptionRow(props: {
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
  readonly option: RequestOption;
  readonly separated: boolean;
}): ReactNode {
  const { option } = props;
  const affirmative =
    option.hint === "allow-once" || option.hint === "allow-for-run" || option.hint === "confirm";
  return (
    <Pressable
      accessibilityHint="Sends this answer"
      accessibilityLabel={[option.label, option.description].filter(Boolean).join(", ")}
      accessibilityRole="button"
      accessibilityState={{ busy: props.busy, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.row,
        props.separated && styles.rowSeparated,
        pressed && styles.rowPressed,
        props.disabled && !props.busy && styles.disabled,
      ]}
    >
      <View style={styles.rowText}>
        <AppText role="secondaryMedium" tone={affirmative ? "ember" : "default"}>
          {props.busy ? "Sending…" : option.label}
        </AppText>
        {option.description === undefined ? null : (
          <AppText role="caption" tone="muted">
            {option.description}
          </AppText>
        )}
      </View>
      {props.busy ? <ActivityIndicator color={color.ember} /> : null}
    </Pressable>
  );
}

/**
 * Every question on one page, each a titled group, because an agent asks a few
 * and reading them together is part of answering them. A secret stays masked,
 * off autofill and out of the keyboard's dictionary.
 */
function RequestForm(props: {
  readonly answers: RequestFormDraft;
  readonly disabled: boolean;
  readonly fields: readonly RequestFormField[];
  readonly onAnswersChange: (answers: RequestFormDraft) => void;
}): ReactNode {
  const progress = requestFormProgress(props.fields, props.answers);
  return (
    <View style={styles.form}>
      {props.fields.map((field, index) => {
        const mode = requestFieldMode(field);
        const values = requestDraftValues(props.answers, field.id);
        const setValues = (next: readonly string[]): void =>
          props.onAnswersChange(withRequestDraftValues(props.answers, field.id, next));
        const baseHint = mode === "one" ? "Choose one" : mode === "many" ? "Choose any" : undefined;
        const hint =
          field.required === false ? (baseHint ? `${baseHint} · Optional` : "Optional") : baseHint;
        const name = field.prompt === "" ? (field.label ?? "Your answer") : field.prompt;
        const position =
          props.fields.length > 1 ? `question ${index + 1} of ${props.fields.length}` : null;
        return (
          <View key={field.id} style={styles.field}>
            {/* One header per question, so the rotor moves question to question. */}
            <View accessibilityRole="header" accessible style={styles.fieldHead}>
              <AppText role="secondaryMedium" selectable style={styles.shrink}>
                {name}
              </AppText>
              {hint === undefined ? null : (
                <AppText role="caption" tone="muted">
                  {hint}
                </AppText>
              )}
            </View>
            {mode === "unavailable" ? (
              <AppText role="caption" tone="soft">
                This question cannot accept an answer. Ask the agent to send it again.
              </AppText>
            ) : mode === "text" ? (
              <>
                <TextInput
                  accessibilityLabel={name}
                  autoCapitalize={field.secret ? "none" : "sentences"}
                  autoComplete="off"
                  autoCorrect={!field.secret}
                  cursorColor={color.ember}
                  editable={!props.disabled}
                  importantForAutofill={field.secret ? "no" : "auto"}
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  maxLength={requestAnswerMaxLength}
                  // Long answers scroll within a bounded field; secrets stay on
                  // one masked line.
                  multiline={!field.secret}
                  onChangeText={(value) => setValues(value ? [value] : [])}
                  placeholder={field.secret ? "Hidden as you type" : "Type your answer"}
                  placeholderTextColor={color.muted}
                  scrollEnabled
                  secureTextEntry={field.secret}
                  selectionColor={color.ember}
                  spellCheck={!field.secret}
                  style={[type.secondary, styles.input, props.disabled && styles.disabled]}
                  value={values[0] ?? ""}
                />
                {field.secret ? (
                  <AppText role="caption" tone="muted">
                    Never saved in this Thread.
                  </AppText>
                ) : null}
              </>
            ) : (
              <>
                <View style={styles.group}>
                  {(field.choices ?? []).map((choice, choiceIndex) => (
                    <FormChoiceRow
                      description={choice.description}
                      disabled={props.disabled}
                      hint={position === null ? hint : `${hint}, ${position}`}
                      // Values are not required to be unique; their position is.
                      key={`${choiceIndex}:${choice.value}`}
                      label={choice.label}
                      mode={mode}
                      onPress={() => {
                        void Haptics.selectionAsync();
                        setValues(toggleRequestChoice(field, values, choice.value));
                      }}
                      selected={values.includes(choice.value)}
                      separated={choiceIndex > 0}
                    />
                  ))}
                </View>
              </>
            )}
          </View>
        );
      })}
      {progress.unavailable > 0 ? (
        <AppText role="caption" tone="muted">
          {requestFormProgressLabel(progress)}
        </AppText>
      ) : null}
    </View>
  );
}

/**
 * A choice that is only marked, never sent. The system's own mark for it: a
 * checkmark at the trailing edge of the chosen row, as Settings draws one.
 */
function FormChoiceRow(props: {
  readonly accessibilityLabel?: string;
  /** The label is an email address, a host or a URL (`isAddress`): drawn as one. */
  readonly addressIn?: "label";
  readonly description: string | undefined;
  readonly disabled: boolean;
  readonly hint: string | undefined;
  readonly label: string;
  readonly mode: "one" | "many";
  readonly onPress: () => void;
  readonly selected: boolean;
  readonly separated: boolean;
}): ReactNode {
  return (
    <Pressable
      accessibilityHint={props.hint}
      accessibilityLabel={
        props.accessibilityLabel ?? [props.label, props.description].filter(Boolean).join(", ")
      }
      accessibilityRole={props.mode === "many" ? "checkbox" : "radio"}
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.row,
        props.separated && styles.rowSeparated,
        pressed && styles.rowPressed,
        props.disabled && styles.disabled,
      ]}
    >
      <View style={styles.rowText}>
        {props.addressIn === "label" ? (
          <AddressText role="secondary" value={props.label} />
        ) : (
          <AppText role="secondary">{props.label}</AppText>
        )}
        {props.description === undefined || props.description === "" ? null : (
          <AppText role="caption" tone="muted">
            {props.description}
          </AppText>
        )}
      </View>
      {props.selected ? (
        <Symbol name="checkmark" size={15} tint={color.ember} weight="semibold" />
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  questionSheet: { padding: space[16] },
  accounts: { gap: space[6] },
  body: { gap: space[12], paddingHorizontal: space[16], paddingTop: space[4] },
  content: { gap: space[4] },
  disabled: { opacity: 0.45 },
  field: { gap: space[6] },
  fieldHead: {
    alignItems: "baseline",
    flexDirection: "row",
    gap: space[10],
    justifyContent: "space-between",
    marginHorizontal: space[2],
  },
  form: { gap: space[16] },
  gone: { gap: space[8], padding: space[16] },
  referenced: { backgroundColor: color.surfaceElevated, flex: 1 },
  settled: { gap: space[12], padding: space[24] },
  settledHead: { alignItems: "center", flexDirection: "row", gap: space[6] },
  group: {
    backgroundColor: "rgba(255, 255, 255, 0.05)",
    borderRadius: radius.lg,
    overflow: "hidden",
  },
  highRisk: { alignItems: "center", flexDirection: "row", gap: space[6] },
  highRiskLabel: { color: color.red },
  input: {
    backgroundColor: "rgba(255, 255, 255, 0.05)",
    borderRadius: radius.lg,
    color: color.text,
    maxHeight: 200,
    minHeight: touchTarget,
    paddingHorizontal: space[14],
    paddingVertical: space[10],
    textAlignVertical: "top",
  },
  // The same field as `input`, with the device a new profile lives on at its end.
  inputWithHome: {
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.05)",
    borderRadius: radius.lg,
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
    paddingStart: space[14],
  },
  inputBeforeHome: {
    color: color.text,
    flex: 1,
    minHeight: touchTarget,
    paddingVertical: space[10],
  },
  moreGlyph: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  monoDetail: {
    backgroundColor: color.surfaceCode,
    borderRadius: radius.lg,
    paddingHorizontal: space[14],
    paddingVertical: space[12],
  },
  monoText: { color: color.textSoft, fontFamily: monoFontFamily },
  nameField: { gap: space[8] },
  nameSuggestions: { flexDirection: "row", flexWrap: "wrap", gap: space[6] },
  pinned: {
    backgroundColor: color.surfaceElevated,
    gap: space[4],
    paddingHorizontal: space[10],
    paddingTop: space[4],
  },
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[10],
    minHeight: touchTarget,
    paddingHorizontal: space[14],
    paddingVertical: space[8],
  },
  rowPressed: { backgroundColor: "rgba(255, 255, 255, 0.05)" },
  rowSeparated: { borderTopColor: color.lineStrong, borderTopWidth: StyleSheet.hairlineWidth },
  rowText: { flex: 1, gap: 1, minWidth: 0 },
  section: { gap: space[10] },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
  shrink: { flexShrink: 1 },
  signInStatus: {
    backgroundColor: "rgba(255, 255, 255, 0.05)",
    borderRadius: radius.lg,
    gap: space[4],
    paddingHorizontal: space[14],
    paddingVertical: space[10],
  },
  signInStatusHead: { alignItems: "center", flexDirection: "row", gap: space[8] },
  status: { gap: space[4] },
  textAction: { justifyContent: "center", minHeight: touchTarget },
});
