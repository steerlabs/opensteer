import { useDockFocus } from "../shell/use-dock-focus.js";
import { useDraftVersion } from "./use-draft-version.js";
import {
  useThreadTranscriptSelector,
  type ThreadTranscriptSnapshot,
} from "@opensteer/client/react";
import type { ClientScope } from "@opensteer/client/connections";
import { assertMessageLogin, enqueueDraft, hostMessageOutbox } from "@opensteer/client/host";
import { useMobileNotifications } from "../ui/notifications-context.js";
import { clientIssue, feedbackActions } from "@opensteer/client/feedback";
import type { ActionLineValue } from "../ui/action-line.js";
import { issueLine, unsavedDraftNotice, useScreenAction } from "../ui/client-feedback.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import { AttachMenu } from "./attach-menu.js";
import { ComposerField, useComposerRoom } from "./composer-field.js";
import { ComposerPicker } from "../ui/composer-reference-picker.js";
import { useAnyListedPlace, useCompactionOffer } from "@opensteer/client/react";
import {
  commandRequestView,
  compactionKeepLabel,
  compactionOfferText,
} from "@opensteer/client/host";
import { authorizeAiSharing, useAiSharing } from "../ui/ai-sharing.js";
import { useDraftPick } from "./use-draft-pick.js";
import {
  useHostSelector,
  useMainComputerAway,
  useModelName,
  useHeldTouch,
  useResumeDelay,
  useTaskExecution,
} from "@opensteer/client/react";
import { VoiceDock, VoiceMic } from "../voice/controls.js";
import { useVoiceAvailable } from "../voice/use-voice-value.js";
import { DictationRecovery, useComposerDictation } from "../dictation/composer-dictation.js";
import { DictationBar, DictationMic, DictationStatus } from "../dictation/controls.js";
import {
  accessModeLabel,
  accountNote,
  deriveSurface,
  findRoute,
  isPlacementPending,
  mutationIdempotencyKey,
  pickedOtherReadyAi,
  placementForSelection,
  resumeTaskExecution,
  runStopRequested,
  threadComposerPlaceholder,
  usageLimitNotice,
  type HostClient,
  type HostSnapshot,
  type RunEntry,
  type ThreadPlacementOption,
  type ThreadSummary,
} from "@opensteer/client/host";
import {
  attachmentMaxBytes,
  type AuthenticatedUser,
  type BrowserPageContentPart,
  type Request,
} from "@opensteer/core";
import * as Haptics from "expo-haptics";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import {
  threadDraftRevision,
  type ThreadDraftQuote,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import { space } from "../theme.js";
import { enter } from "../ui/motion.js";
import { useReduceMotion } from "../ui/reduce-motion.js";
import { useTouchKey } from "../ui/arrival-guard.js";
import { ComposerAction } from "../ui/composer-action.js";
import { AppText } from "../ui/primitives.js";
import { usePaneInView } from "../ui/pane.js";
import { ComposerDockRow, useComposerTabDock, type ComposerMenu } from "./composer-dock.js";
import { ComposerBar, composerLaneHeight } from "./composer-bar.js";
import { composerView } from "./composer-model.js";
import { ComposerPills } from "./composer-pills.js";
import {
  attachmentKey,
  draftAttachmentPart,
  sameDraftAttachmentKeys,
  useDraftAttachments,
} from "./draft-attachments.js";
import { ComposerShelf } from "./shelf/composer-shelf.js";
import { askAbout, placeReferenceSection } from "./shelf/place-menu.js";
import { useComposerShelf, useDraftPlaces } from "./shelf/use-composer-shelf.js";
import { AnswerBar } from "./answer-bar.js";
import { CommandRequestCard } from "./command-request-card.js";
import { QuestionRequestCard } from "./question-card.js";
import { RequestCard } from "./request-card.js";
import type { ThreadMutationClaim, ThreadMutationGate } from "./thread-mutation-gate.js";
import { UsageNotice } from "./usage-notice.js";
import { ComposerOutcome, ComposerNotice } from "./composer-notice.js";

/**
 * The one surface at the bottom of a Thread: the composer, and whatever
 * Opensteer is currently waiting on, docked into it.
 *
 * The draft is what is being typed and is the person's to change. Send hands
 * the message to the app's outbox, which writes it to this phone before
 * anything goes out and delivers it when the connection is ready, so the bar
 * stays usable offline. The transcript shows each message on its way, where
 * it will stand; nothing about it waits in the bar. Only a failure to write it
 * down here is said beside the bar, and the draft stays.
 */
export const Composer = memo(function Composer(props: {
  /** How far the page's own bar reaches down over what is docked here. */
  readonly header?: number;
  readonly menu: ComposerMenu;
  /** Whether its pane is in front; one stacked out of sight holds no subscription. */
  readonly observed?: boolean;
  readonly variant?: "conversation" | "work";
  /** What the task runs on now, which the draft's pick stands over. */
  readonly choice: Pick<
    ThreadSummary,
    | "accessMode"
    | "environmentId"
    | "harnessInstanceId"
    | "id"
    | "modelLabel"
    | "modelSelection"
    | "nextExecution"
    | "runnerLabel"
  >;
  readonly placements: readonly ThreadPlacementOption[];
  /** Whether the computer's AIs are read yet; until then a missing one is only on its way. */
  readonly resources: {
    readonly loaded: boolean;
    readonly unreadable: boolean;
    readonly reconnecting: boolean;
  };
  /** The person taps into the field, writes or dictates. Restoring focus or a draft does nothing. */
  readonly onWrite?: () => void;
  /**
   * False while the Host is unreachable. A decision is never queued: its
   * controls stay usable and a tap says it didn't go out.
   */
  readonly canRespond: boolean;
  readonly deploymentId: string;
  /** What stops this Thread accepting anything, in words, or null. */
  readonly disabledReason: string | null;
  /** An archived Thread keeps its transcript; its bar keeps only a sentence. */
  readonly readOnly?: boolean;
  readonly drafts: ThreadDraftStore;
  readonly highlightRequestId: string | null;
  readonly hostClient: HostClient;
  readonly mutationGate: ThreadMutationGate;
  /**
   * The page the person is looking at, included with the next message unless
   * they remove it. Removing it holds for this message and this page only.
   * Places put on the draft stand beside it.
   */
  readonly page?: BrowserPageContentPart | null;
  readonly onChangeModel: (conversation?: boolean) => void;
  readonly placeholder: string;
  readonly requests: readonly Request[];
  readonly onMoreRequests?: () => void;
  /**
   * Words handed back to the composer, such as a queued message taken back to
   * be reworded. Each new value joins the draft once, ahead of what is there.
   */
  /** Focus after a quote or an edit has been saved in this draft. */
  readonly focusDraft?: number;
  readonly running: boolean;
  /** What Resume goes on with after a stop or a failure: the empty bar's circle. Null for nothing. */
  readonly resume?: { readonly limited?: true; readonly runId?: string } | null;
  readonly replyStopRunId: string | null;
  readonly runStopping: boolean;
  /** Names what Stop stops, where more than one thing on screen can be stopped. */
  readonly stopLabel?: string;
  /** Why the model and access settings cannot be changed right now, or null. */
  readonly settingsDisabledReason: string | null;
  readonly threadId: string;
  /** Latest refused usage-limit run in the transcript, if any. */
  readonly usageLimitRun?: RunEntry | null;
  /** True while the turn's own usage-limit card is shown for the task's current account. */
  readonly usageLimitShown?: boolean;
  readonly user: AuthenticatedUser;
  /** Home's composer, which offers the voice button beside the microphone. */
  readonly voice?: boolean;
}): ReactNode {
  const aiSharing = useAiSharing();
  const surface = useMemo(
    () => deriveSurface(props.requests, props.user, props.highlightRequestId),
    [props.highlightRequestId, props.requests, props.user],
  );
  const outbox = hostMessageOutbox(props.hostClient);
  const notifications = useMobileNotifications();
  const { deploymentId, drafts, hostClient, threadId } = props;
  const userId = props.user.id;
  useDraftVersion(drafts, deploymentId, userId, threadId);
  const draft = drafts.readDraft(deploymentId, userId, threadId);
  const text = draft?.text ?? "";
  // The caret, as state only so an `@` or `/` it follows opens the picker.
  const [caret, setCaret] = useState(text.length);
  const inView = usePaneInView();
  const quote = draft?.quote ?? null;
  const [sending, setSending] = useState(false);
  // What Send came to, beside the bar: a message that couldn't be written down here.
  const [failure, setFailure] = useState<ActionLineValue | null>(null);
  const draftPick = useDraftPick(drafts, deploymentId, userId, threadId);
  const { choice, placements, resources } = props;
  const reportPick = useCallback((error: unknown) => {
    const issue = clientIssue(error, { operation: "action", label: "change this" });
    if (issue !== null) setFailure(issueLine(issue, `pick:${Date.now()}`));
  }, []);
  const execution = useTaskExecution({
    client: hostClient,
    draft: draftPick,
    onError: reportPick,
    outbox,
    placements,
    thread: choice,
  });
  const usageNotice = useMemo(
    () =>
      props.usageLimitShown && execution.selection.harnessInstanceId === choice.harnessInstanceId
        ? null
        : usageLimitNotice({
            ...(props.usageLimitRun ? { entries: [props.usageLimitRun] } : {}),
            placements,
            scope: { deploymentId, userId },
            selection: execution.selection,
          }),
    [
      choice.harnessInstanceId,
      deploymentId,
      execution.selection,
      placements,
      props.usageLimitRun,
      props.usageLimitShown,
      userId,
    ],
  );
  const placement = placementForSelection(placements, execution.selection);
  const route = findRoute(placements, execution.selection);
  const modelName = useModelName(
    execution.selection.modelSelection.modelId,
    route?.model.displayName,
  );
  const executionPending = isPlacementPending({
    placement,
    reconnecting: resources.reconnecting,
    resourcesLoaded: resources.loaded,
    resourcesUnreadable: resources.unreadable,
    selectionEnvironmentId: choice.environmentId,
  });
  const executionBlockedReason = executionPending
    ? null
    : placement === null
      ? "This AI account is no longer here."
      : placement.available
        ? null
        : placement.detail;
  const stopAction = useScreenAction<string | null, void>(
    props.hostClient,
    props.replyStopRunId ? `run-stop:${threadId}:${props.replyStopRunId}` : `task-stop:${threadId}`,
    {
      label: props.replyStopRunId ? "stop the reply" : "stop the task",
      done: "stopped",
      execute: async (runId) => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
        if (runId === null) await hostClient.stopTask(threadId);
        else await hostClient.stopRun(threadId);
      },
      ...(props.replyStopRunId !== null && {
        reconcile: async (runId: string | null) => {
          if (runId === null) return null;
          const detail = hostClient.getThreadTranscript(threadId)?.getSnapshot();
          if (!detail?.synchronized) return null;
          const running = detail.runQueue.some(
            (run) => run.id === runId && run.threadId === threadId,
          );
          return !running || runStopRequested(detail.entries, runId)
            ? { kind: "confirmed" as const, value: undefined }
            : null;
        },
      }),
    },
  );
  const stopping = stopAction.running;
  const resumeAction = useScreenAction<void, void>(props.hostClient, `queue-resume:${threadId}`, {
    label: "resume the task",
    done: "resumed",
    execute: async () => {
      await resumeTaskExecution(hostClient, choice, props.resume ?? {}, execution, placements);
    },
  });
  // A reply Stop can settle from that Run’s evidence. The task Stop covers its whole tree.
  // Subscribe only while a reply Stop is unconfirmed so streaming tokens never redraw the composer.
  const { replyStopRunId } = props;
  const stopUnconfirmed = stopAction.state.outcome?.kind === "unconfirmed";
  const watchStopEvidence = stopUnconfirmed && replyStopRunId !== null;
  const selectStopEvidence = useCallback(
    (detail: ThreadTranscriptSnapshot) =>
      replyStopRunId !== null &&
      detail.synchronized &&
      (!detail.runQueue.some((run) => run.id === replyStopRunId && run.threadId === threadId) ||
        runStopRequested(detail.entries, replyStopRunId)),
    [replyStopRunId, threadId],
  );
  const stopEvidence = useThreadTranscriptSelector(
    watchStopEvidence ? props.hostClient : null,
    watchStopEvidence ? threadId : null,
    selectStopEvidence,
    Object.is,
    props.observed ?? true,
  );
  const { reconcile: reconcileStop } = stopAction;
  useEffect(() => {
    if (stopUnconfirmed && stopEvidence) void reconcileStop();
  }, [reconcileStop, stopEvidence, stopUnconfirmed]);
  const [draftFailure, setDraftFailure] = useState<string | null>(null);
  const draftNotice = drafts.readDraftUnsaved(deploymentId, userId, threadId)
    ? unsavedDraftNotice(text, "This draft could not be saved on this phone.")
    : draftFailure;
  const input = useRef<ComposerEditorHandle>(null);
  const tabDock = useComposerTabDock();
  const active = tabDock && props.observed !== false;
  const { focused, onFocus, onBlur } = useDockFocus(active, input);
  // Out of view, the field lets go of the keyboard: nothing is typed where it
  // cannot be seen.
  useEffect(() => {
    if (!inView) input.current?.blur();
  }, [inView]);
  const { held: menuHeld, settle } = props.menu;
  const inFlight = useRef(false);
  const draftText = useRef(text);
  draftText.current = text;
  /**
   * False once this bar is gone. A refusal that arrives after that leaves the
   * command on the phone, to be answered again and handed back to the draft
   * the next time this Thread is open, rather than to no draft at all.
   */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const staged = useDraftAttachments({
    client: hostClient,
    draftKey: threadId,
    drafts,
    files: { deploymentId, threadId, userId },
  });
  // Files still on their way, or a place still being read, hold Send; the
  // shelf says why on its one line.
  const tabsToAdd = useAnyListedPlace(hostClient);
  const places = useDraftPlaces({
    deploymentId,
    draftKey: threadId,
    drafts,
    hostClient,
    offered: props.page ?? null,
    userId,
  });

  // While the main computer is asleep, messages still queue, but nothing can stop or answer.
  const away = useMainComputerAway(hostClient.connection);
  // Writing to a Done task reopens it.
  const selectDone = useCallback(
    (snapshot: HostSnapshot) =>
      snapshot.threads.find((thread) => thread.id === threadId)?.doneAt != null,
    [threadId],
  );
  const done = useHostSelector(hostClient, selectDone);
  const readOnly = props.readOnly ?? false;
  const disabled = props.disabledReason !== null || outbox === null || readOnly;
  const textHidden = surface !== null && surface.textRole === "hidden";
  // A question the viewer can answer turns this bar into its answer field,
  // unless a message is already being written here: that draft keeps the bar
  // until it is sent or emptied, or the person chooses to answer instead.
  // A command an agent proposed is reviewed on its own card, whatever its form says.
  const commandCard = surface === null ? null : commandRequestView(surface.request);
  const question = surface !== null && surface.textRole === "answer" && !readOnly ? surface : null;
  const holdsDraft =
    text.trim() !== "" || staged.items.length > 0 || places.chosen > 0 || quote !== null;
  const [answerInstead, setAnswerInstead] = useState<string | null>(null);
  const answering = question !== null && (!holdsDraft || answerInstead === question.request.id);
  const speech = useComposerDictation({
    deploymentId,
    draftKey: threadId,
    drafts,
    inactive: readOnly || textHidden || answering,
    inputRef: input,
    onStart: props.onWrite,
    text,
    userId,
  });
  const { dictating, displayedText, owner, voiceOn } = speech;
  // Which control the bar shows, and whether its settings row is open, is
  // arithmetic over the state above — including the rule that keeps one message
  // in flight at a time, because a second claim would be a second key for a
  // Thread that has not answered the first.
  const shelf = useComposerShelf({
    places: readOnly ? null : places,
    quote: readOnly ? null : quote,
    sending,
    staged,
  });
  const inUse = !readOnly && !textHidden && !answering && (focused || dictating || menuHeld);
  const room = useComposerRoom(tabDock, props.observed !== false && inUse, props.header);
  const voiceReady = useVoiceAvailable() && props.voice === true;
  const view = composerView({
    attachments: staged.items.length + places.chosen,
    attachmentsReady: staged.settled,
    canRespond: outbox !== null,
    disabledReason: props.disabledReason,
    compactAtRest: room.compact,
    focused,
    pendingCommand: false,
    presenting: room.compact ? inUse : menuHeld,
    quote: quote !== null,
    readOnly,
    resumable:
      props.resume != null &&
      !(props.resume.limited && !pickedOtherReadyAi(choice, execution, placements)) &&
      !executionBlockedReason &&
      !executionPending,
    running: props.running,
    sending,
    text: displayedText,
    textHidden,
    voice: voiceReady,
  });
  const resting = room.compact && !view.expanded;
  // While dictating, Send is in the dictation bar and Stop keeps its place here.
  const showStop = view.stopBesideSend || (dictating && props.running && !readOnly);
  const ending = stopping || props.runStopping;
  const [touched, touches] = useHeldTouch();
  const actionKey = useTouchKey(view.action === "resume" ? "resume" : undefined, touched);
  const delayResume =
    useResumeDelay(
      showStop || view.action === "stop" || ending
        ? "stop"
        : view.action === "resume"
          ? "resume"
          : undefined,
      undefined,
      touched,
    ) || ending;
  // A narrow reply lane gives up the microphone before Stop or Send.
  const showMic = !dictating && !voiceOn && (!resting || room.fits(showStop ? 3 : 2));
  const canSend = view.canSend || (dictating && !disabled && !sending && staged.settled);
  // While the agent works a message reaches it at once; a held Send waits for its reply to end.
  const canQueue =
    props.running &&
    props.variant !== "conversation" &&
    (holdsDraft || displayedText.trim() !== "");
  const queue = canQueue
    ? { longPress: { label: "Queue message", onPress: () => void send("queue") } }
    : {};
  const changeText = (next: string): void => {
    draftText.current = next;
    speech.syncDraftText(next);
    void drafts
      .writeDraft(deploymentId, userId, threadId, next, { debounce: true })
      .catch(() => undefined);
  };
  const editText = (next: string): void => {
    if (next !== text) {
      hostClient.connection.activity?.();
      props.onWrite?.();
    }
    changeText(next);
    speech.release();
  };

  // The update this message answers. It lives with the draft, so it survives
  // leaving the screen and relaunching the app exactly as the words do.
  const changeQuote = (next: ThreadDraftQuote | null): void => {
    void drafts.writeDraftQuote(deploymentId, userId, threadId, next).catch(() => undefined);
  };

  useEffect(() => {
    if (props.focusDraft) input.current?.focus();
  }, [props.focusDraft]);

  /**
   * The Thread's one claim, in this bar's name. A pending command is durable
   * before it is dispatched, so the claim it was sent under outlives the call
   * that made it and its retry continues that claim rather than asking for a
   * second one; anything else waiting on the Host — a settings change whose
   * sheet has been dismissed, a Request answer — holds the claim instead and
   * this returns null.
   */
  const claimMessage = useCallback(
    (): ThreadMutationClaim | null => props.mutationGate.acquire("message"),
    [props.mutationGate],
  );

  const selectReturnHint = useCallback(
    (snapshot: HostSnapshot) =>
      snapshot.threads.find((thread) => thread.id === threadId)?.returnHint,
    [threadId],
  );
  const returnHint = useHostSelector(hostClient, selectReturnHint);
  const compactionOffer = useCompactionOffer(
    returnHint,
    `${deploymentId}/${userId}/${threadId}`,
    useMobileClient().usageNotices,
  );
  const { freshContext } = execution;
  const summarize = compactionOffer.visible && !freshContext && !execution.execution;
  const sendMessage = async (
    scope: ClientScope,
    sourceText: string,
    delivery: "auto" | "queue",
  ): Promise<void> => {
    if (
      !canSend ||
      inFlight.current ||
      (sourceText.trim() === "" && staged.items.length === 0 && places.chosen === 0)
    )
      return;
    if (staged.renew()) return;
    // Every file is on the Host, or Send is not offered: words never go on
    // without the files meant to travel with them.
    const carried = staged.items;
    const attachments = carried.flatMap((item) => {
      const part = draftAttachmentPart(item);
      return part === null ? [] : [part];
    });
    if (attachments.length !== carried.length) return;
    const shownPlaces = draft?.places ?? [];
    const carriedPlaces = places.carried();
    const source = await drafts.readSavedDraft(deploymentId, userId, threadId);
    const revision = threadDraftRevision(source);
    if (
      !revision ||
      source?.text.trim() !== sourceText.trim() ||
      source?.quote?.messageId !== quote?.messageId ||
      JSON.stringify(source?.places ?? []) !== JSON.stringify(shownPlaces) ||
      !sameDraftAttachmentKeys(source?.attachments ?? [], carried)
    ) {
      setFailure(issueLine({ code: "draft-changed" }, `send:${Date.now()}`));
      return;
    }
    if (!(await authorizeAiSharing(aiSharing, hostClient))) return;
    if (!mounted.current || inFlight.current || outbox === null) return;
    const claim = claimMessage();
    if (claim === null) return;
    inFlight.current = true;
    setSending(true);
    setFailure(null);
    try {
      // Before the network, and awaited: the device has to know about this
      // message before the Host does.
      // Which private copy is which file travels with the command, one entry
      // per file and null for a file only the Host holds, so a relaunch can
      // still hand a refused message's files back, or delete the copies once
      // the Host has them.
      const assertCurrent = () =>
        assertMessageLogin(scope, hostClient.connection.getSnapshot().scope);
      const id = await enqueueDraft(
        outbox,
        scope,
        {
          type: "thread.sendMessage",
          threadId,
          content: [
            ...(sourceText.trim() ? [{ type: "text" as const, text: sourceText.trim() }] : []),
            ...carriedPlaces,
            ...attachments,
          ],
          delivery,
          ...(execution.execution ? { execution: execution.execution } : {}),
          idempotencyKey: mutationIdempotencyKey("message"),
          ...(freshContext
            ? { freshContext }
            : summarize
              ? { compaction: "compactFirst" as const }
              : {}),
          ...(quote ? { quotedMessageId: quote.messageId } : {}),
        },
        {
          target: threadId,
          revision,
          assertCurrent,
          bindDraft: () => drafts.bindSend(scope, threadId, revision),
          localAttachmentUris: carried.map((item) => item.localUri),
        },
      );
      void notifications.registration.afterSuccessfulSend();
      const cleared = await drafts
        .consume(deploymentId, userId, threadId, revision, source.pick)
        .catch(() => false);
      if (!cleared) return;
      void outbox.forgetHandoff(scope, id).catch(() => {});
      // Felt as it is written down, which is when the transcript draws it.
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      // The claim took the draft's words; the field empties unless words were
      // typed while it was being written. Read the store, not the render's copy,
      // which the claim may already have emptied.
      const left = drafts.readDraft(deploymentId, userId, threadId)?.text ?? "";
      if (left === "") {
        const editor = input.current;
        editor?.restore({
          composing: false,
          generation: editor.readSnapshot().generation + 1,
          selection: { start: 0, end: 0 },
          text: "",
        });
        places.reset();
      }
      staged.release(carried.map(attachmentKey));
    } catch (error) {
      const issue = clientIssue(error, { operation: "action", label: "save this message" });
      setFailure(issue === null ? null : issueLine(issue, `send:${Date.now()}`));
    } finally {
      inFlight.current = false;
      setSending(false);
      props.mutationGate.release(claim);
    }
  };

  const latestSend = useRef({ canSend, sendMessage });
  latestSend.current = { canSend, sendMessage };
  const finishingSend = useRef(false);
  const send = async (delivery: "auto" | "queue" = "auto"): Promise<void> => {
    if (finishingSend.current) return;
    const scope = hostClient.connection.getSnapshot().scope;
    if (!scope) {
      setFailure(issueLine({ code: "sign-in" }, `send:${Date.now()}`));
      return;
    }
    const releaseQuote =
      dictating || speech.saving
        ? drafts.holdReplyQuote(deploymentId, userId, threadId)
        : undefined;
    if (releaseQuote === null) return;
    finishingSend.current = true;
    try {
      const generation = input.current?.readSnapshot().generation ?? null;
      const result = await speech.finishForSend();
      if (result.kind === "abort" || !mounted.current) return;
      let words = result.kind === "committed" ? result.text : draftText.current;
      // The field's last keystroke, or an autocorrection the tap on Send accepted, can
      // still be on its way to React: read what the field holds now.
      if (result.kind !== "committed" && input.current !== null && generation !== null) {
        const flushed = await input.current.flushPendingInput(generation).catch(() => null);
        if (flushed === null || flushed.composing) return;
        words = flushed.text;
      }
      if (!mounted.current || !speech.visible.current || !latestSend.current.canSend) return;
      // Keep the quote and other carried content from the tap while the
      // dictated words save. The current view still decides if Send is allowed.
      const submit = releaseQuote ? sendMessage : latestSend.current.sendMessage;
      await submit(scope, words, delivery);
    } finally {
      releaseQuote?.();
      finishingSend.current = false;
    }
  };

  const stop = async (): Promise<void> => {
    if (stopping || props.runStopping || !props.running || away !== null) return;
    await stopAction.run(props.replyStopRunId);
  };

  // Not the connection: offline, an answer is tapped and said not to have gone out.
  const canStartRequestResponse = (): boolean =>
    !readOnly && props.disabledReason === null && !inFlight.current;

  const requestDisabledReason = readOnly
    ? "This thread is archived."
    : props.disabledReason !== null
      ? props.disabledReason
      : away !== null
        ? away.title
        : sending
          ? "Finish sending your message before responding."
          : null;

  // Opening + at rest must leave its anchor beside the switch.
  const hold = useCallback(() => {
    if (!resting) props.menu.hold();
  }, [props.menu, resting]);

  const cannotAttach = textHidden
    ? "Answer the request above first."
    : disabled
      ? (props.disabledReason ?? "Nothing can be added to this task right now.")
      : null;

  const reduceMotion = useReduceMotion();
  // Writing past an open approval answers it: the Home declines it and gives the agent the words.
  const approvalOpen = surface?.request.kind === "harness.approval";
  const firstPlace = view.readOnly ? undefined : places.shown[0];
  const pills = (
    <ComposerPills
      accessMode={execution.accessMode}
      accessModes={placement?.accessModes ?? null}
      withheldAccessModes={placement?.withheldAccessModes}
      disabledReason={props.settingsDisabledReason}
      blockedReason={executionBlockedReason}
      missing={placement && accountNote(placement)}
      returning={placement?.returning}
      pending={executionPending}
      driverKind={placement?.driverKind}
      engineName={placement?.engineName ?? "AI"}
      modelLabel={[
        route?.model.displayName ??
          (execution.execution ? modelName : choice.modelLabel.trim() || "Choose model"),
        // An engine that cannot keep the task's mode says the one it will use.
        execution.accessMode === execution.keptAccessMode
          ? null
          : accessModeLabel(execution.accessMode),
      ]
        .filter(Boolean)
        .join(" · ")}
      model={route?.model ?? null}
      modelOptions={execution.selection.modelSelection.options}
      onOpenModel={() => props.onChangeModel()}
      onPresent={hold}
    />
  );
  // Only a full-width bar can cover the tray's foot. Beside the switch the tray stands alone.
  const tray =
    surface === null ? null : (
      <Animated.View {...(reduceMotion ? {} : { entering: enter })} key={surface.request.id}>
        {commandCard !== null ? (
          <CommandRequestCard
            deploymentId={deploymentId}
            disabled={!props.canRespond || requestDisabledReason !== null}
            docked={!room.compact}
            highlighted={surface.request.id === props.highlightRequestId}
            hostClient={hostClient}
            request={surface.request}
            room={room.card}
            view={commandCard}
          />
        ) : question !== null ? (
          <QuestionRequestCard
            canRespond={props.canRespond}
            canStartResponse={canStartRequestResponse}
            docked={!room.compact}
            composer={answering ? "answer" : "message"}
            deploymentId={deploymentId}
            disabledReason={requestDisabledReason}
            highlighted={question.request.id === props.highlightRequestId}
            hostClient={hostClient}
            mutationGate={props.mutationGate}
            running={props.running}
            {...(answering
              ? holdsDraft
                ? { onBackToMessage: () => setAnswerInstead(null) }
                : {}
              : { onAnswerHere: () => setAnswerInstead(question.request.id) })}
            surface={question}
          />
        ) : (
          <RequestCard
            canRespond={props.canRespond}
            deploymentId={deploymentId}
            docked={!room.compact}
            highlighted={surface.request.id === props.highlightRequestId}
            onPresent={hold}
            onSettle={settle}
            canStartResponse={canStartRequestResponse}
            disabledReason={requestDisabledReason}
            hostClient={props.hostClient}
            mutationGate={props.mutationGate}
            surface={surface}
          />
        )}
      </Animated.View>
    );
  return (
    <View style={styles.dock}>
      {props.onMoreRequests ? (
        <Pressable accessibilityRole="button" onPress={props.onMoreRequests}>
          <AppText role="caption">Show more requests</AppText>
        </Pressable>
      ) : null}
      {view.readOnly ? null : <UsageNotice notice={usageNotice} onOpen={props.onChangeModel} />}
      {done ? (
        <ComposerNotice icon="checkmark.circle">Done · Sending reopens it</ComposerNotice>
      ) : null}
      {(freshContext || summarize) && !answering ? (
        <ComposerNotice
          action={
            freshContext
              ? { label: feedbackActions.undo, onPress: () => execution.setFreshContext(false) }
              : { label: compactionKeepLabel, onPress: compactionOffer.dismiss }
          }
          icon="sparkles"
        >
          {freshContext
            ? "Your next message starts without earlier messages. The transcript stays here."
            : compactionOfferText}
        </ComposerNotice>
      ) : null}
      {stopAction.line === null ? null : (
        <ComposerOutcome line={stopAction.line} onClose={stopAction.dismiss} />
      )}
      {resumeAction.line === null ? null : (
        <ComposerOutcome line={resumeAction.line} onClose={resumeAction.dismiss} />
      )}
      <DictationRecovery
        deploymentId={deploymentId}
        draftKey={threadId}
        drafts={drafts}
        onError={setDraftFailure}
        userId={userId}
      />
      {draftNotice === null ? null : <ComposerNotice tone="failed">{draftNotice}</ComposerNotice>}
      {failure === null ? null : (
        <ComposerOutcome line={failure} onClose={() => setFailure(null)} />
      )}
      <ComposerPicker
        caret={caret}
        commands={placement?.commands}
        editor={input}
        files={{ computer: choice.runnerLabel, place: { threadId } }}
        hostClient={hostClient}
        onPlace={(place) => places.add([place])}
        placeSection={(open, query) => placeReferenceSection(places, open, query)}
        text={
          focused && !dictating && !disabled && !textHidden && !answering ? displayedText : null
        }
        threadId={threadId}
      />
      <DictationStatus controller={speech.controller} snapshot={speech.snapshot} owner={owner} />
      <VoiceDock />
      <View style={room.compact ? styles.dock : undefined}>
        {tray}
        <ComposerDockRow>
          {answering ? (
            <AnswerBar
              tabDock={active}
              awayReason={away?.title ?? null}
              canRespond={props.canRespond && away === null}
              canStartResponse={canStartRequestResponse}
              gate={props.mutationGate}
              hostClient={hostClient}
              key={question.request.id}
              onStop={props.running ? () => void stop() : null}
              stopBusy={stopping || props.runStopping}
              stopLabel={props.stopLabel ?? "Stop this run"}
              surface={question}
            />
          ) : (
            <ComposerBar
              shape={view.shape}
              {...(view.readOnly
                ? {}
                : {
                    shelf: (
                      <ComposerShelf
                        disabled={disabled}
                        hostClient={hostClient}
                        onDismissNotice={staged.dismissNotice}
                        onRemoveFile={staged.remove}
                        onRemovePlace={places.remove}
                        onRemoveReply={() => changeQuote(null)}
                        onRetry={(keys) => {
                          for (const key of keys) staged.retry(key);
                        }}
                        shelf={shelf}
                      />
                    ),
                  })}
              {...(view.readOnly
                ? {}
                : {
                    leading: (
                      <AttachMenu
                        blocked={cannotAttach}
                        held={staged.items.length}
                        holder="message"
                        onPick={(from) => void staged.pick(from)}
                        onPresent={hold}
                        onSettle={settle}
                        tabs={
                          tabsToAdd
                            ? { deploymentId, draftKey: threadId, offered: props.page ?? null }
                            : null
                        }
                        onTake={(photo) => void staged.take(photo)}
                      />
                    ),
                  })}
              field={
                view.readOnly ? (
                  // An archived thread keeps its bar so the screen does not change
                  // shape when it is opened, and keeps nothing else: there is no
                  // draft to save and no setting left that would take effect.
                  <View style={styles.archived}>
                    <AppText numberOfLines={2} role="secondary" tone="muted">
                      {props.disabledReason ?? "This thread is archived."}
                    </AppText>
                  </View>
                ) : view.showField ? (
                  <ComposerField
                    open={view.expanded || dictating}
                    onPress={() => input.current?.focus()}
                    onTouchStart={() => {
                      if (focused && menuHeld) settle();
                      if (!disabled) props.onWrite?.();
                    }}
                    accessibilityLabel="Message"
                    maxImageBytes={attachmentMaxBytes}
                    onBlur={onBlur}
                    onChangeText={editText}
                    onFocus={() => {
                      onFocus();
                      settle();
                    }}
                    onPasteImages={(pasted) => void staged.paste(pasted)}
                    draftPasteTarget={staged.pasteTarget}
                    onSelectionChange={(next) => {
                      speech.onSelectionChange(next);
                      setCaret(next.start);
                    }}
                    placeholder={
                      approvalOpen
                        ? threadComposerPlaceholder(false, true)
                        : firstPlace === undefined
                          ? props.placeholder
                          : askAbout(firstPlace.kind)
                    }
                    inputRef={input}
                    value={text}
                  />
                ) : (
                  // The open Request is answered by choosing, so the bar holds only its
                  // controls: the AI stands where the words would, on their line.
                  <View style={styles.controlsLane}>{pills}</View>
                )
              }
              {...(view.action === null
                ? {}
                : {
                    action: (
                      <View {...touches} style={{ flexDirection: "row" }}>
                        {showMic ? (
                          <DictationMic
                            controller={speech.controller}
                            snapshot={speech.snapshot}
                            owner={owner}
                            disabled={readOnly || textHidden}
                            onStart={speech.start}
                          />
                        ) : null}
                        {showStop ? (
                          <ComposerAction
                            busy={stopping || props.runStopping}
                            disabled={stopping || props.runStopping || away !== null}
                            kind="stop"
                            label={props.stopLabel ?? "Stop this run"}
                            onPress={() => void stop()}
                          />
                        ) : null}
                        {!dictating ? (
                          <View>
                            {view.action === "voice" ? (
                              <VoiceMic
                                disabled={readOnly || textHidden}
                                face="disc"
                                onLine={setFailure}
                              />
                            ) : view.action === "stop" ? (
                              <ComposerAction
                                key={actionKey}
                                busy={stopping || props.runStopping}
                                disabled={stopping || props.runStopping || away !== null}
                                kind="stop"
                                label={props.stopLabel ?? "Stop this run"}
                                onPress={() => void stop()}
                              />
                            ) : view.action === "resume" ? (
                              <ComposerAction
                                key={actionKey}
                                busy={resumeAction.running}
                                disabled={delayResume || disabled || away !== null}
                                kind="resume"
                                label="Resume"
                                onPress={() => void resumeAction.run()}
                              />
                            ) : (
                              <ComposerAction
                                busy={sending}
                                disabled={!canSend}
                                kind="send"
                                label={
                                  sending
                                    ? "Sending"
                                    : summarize
                                      ? "Summarize and send"
                                      : "Send message"
                                }
                                {...queue}
                                onPress={() => void send()}
                              />
                            )}
                          </View>
                        ) : null}
                      </View>
                    ),
                  })}
              {...(dictating
                ? {
                    accessory: (
                      <DictationBar
                        {...queue}
                        canSend={canSend}
                        controller={speech.controller}
                        onSend={() => void send()}
                        owner={owner}
                        snapshot={speech.snapshot}
                      />
                    ),
                  }
                : view.showPills
                  ? { accessory: pills }
                  : {})}
            />
          )}
        </ComposerDockRow>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  archived: {
    flex: 1,
    justifyContent: "center",
    minHeight: composerLaneHeight,
    paddingHorizontal: space[6],
  },
  dock: { gap: space[8] },
  controlsLane: { flex: 1, justifyContent: "center", minHeight: composerLaneHeight, minWidth: 0 },
});
