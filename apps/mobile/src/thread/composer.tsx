import { useThreadTranscript } from "@opensteer/client/react";
import type { ClientScope } from "@opensteer/client/connections";
import { assertMessageLogin, enqueueDraftReply, hostMessageOutbox } from "@opensteer/client/host";
import { useMobileNotifications } from "../ui/notifications-context.js";
import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import { setStringAsync } from "expo-clipboard";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { issueLine, useScreenAction } from "../ui/client-feedback.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import { ComposerEditor } from "../ui/composer-editor.js";
import {
  activeReferenceQuery,
  clearReference,
  ComposerReferencePicker,
  insertReference,
  personalReferenceSections,
  startReference,
} from "../ui/composer-reference-picker.js";
import { useCompactionOffer } from "@opensteer/client/react";
import { commandRequestView, compactionOfferText } from "@opensteer/client/host";
import { authorizeAiSharing, useAiSharing } from "../ui/ai-sharing.js";
import { useHostSelector } from "@opensteer/client/react";
import { useFocusEffect } from "@react-navigation/native";
import { VoiceDock, VoiceMic } from "../voice/controls.js";
import { useVoiceAvailable, useVoiceOn } from "../voice/use-voice-value.js";
import { useId } from "react";
import { useDictation } from "../dictation/context.js";
import { DictationBar, DictationMic, DictationStatus } from "../dictation/controls.js";
import { dictationLabels, dictationView } from "@opensteer/client/dictation";
import {
  deriveSurface,
  mutationIdempotencyKey,
  runStopRequested,
  type HostClient,
  type UsageLimitNotice,
} from "@opensteer/client/host";
import {
  attachmentMaxBytes,
  attachmentMessageMaxCount,
  type AuthenticatedUser,
  type BrowserPageContentPart,
  type Request,
  type ModelSelection,
  type ThreadAccessMode,
} from "@opensteer/core";
import type { HarnessModelDescriptor } from "@opensteer/protocol";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AccessibilityInfo, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated from "react-native-reanimated";
import {
  threadDraftRevision,
  type ThreadDraftQuote,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import { controlFontScaleLimit, space, touchTarget, type } from "../theme.js";
import { appear, enter, exit } from "../ui/motion.js";
import { ComposerAction } from "../ui/composer-action.js";
import { AppText } from "../ui/primitives.js";
import { usePaneInView } from "../ui/pane.js";
import { ComposerBar, ComposerGlyph, composerLaneHeight } from "./composer-bar.js";
import { NativeMenu, type NativeMenuOption, type NativeMenuSection } from "./composer-menu.js";
import { composerView } from "./composer-model.js";
import { ComposerPills } from "./composer-pills.js";
import {
  attachmentKey,
  draftAttachmentPart,
  sameDraftAttachmentKeys,
  useDraftAttachments,
} from "./draft-attachments.js";
import { ComposerShelf } from "./shelf/composer-shelf.js";
import { PlaceSheet } from "./shelf/place-sheet.js";
import { placeMenuOptions, placeReferenceSection } from "./shelf/place-menu.js";
import { askAbout, RestMark } from "./shelf/shelf-lane.js";
import { useComposerShelf, useDraftPlaces } from "./shelf/use-composer-shelf.js";
import { AnswerBar } from "./answer-bar.js";
import { CommandRequestCard } from "./command-request-card.js";
import { QuestionRequestCard } from "./question-card.js";
import { RequestCard } from "./request-card.js";
import type { ThreadMutationClaim, ThreadMutationGate } from "./thread-mutation-gate.js";
import { UsageNotice } from "./usage-notice.js";
import { setTaskDone, useTaskDoneLine } from "../threads/task-row.js";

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
export function Composer(props: {
  /** Whether its pane is in front; one stacked out of sight holds no subscription. */
  readonly observed?: boolean;
  readonly variant?: "conversation" | "work";
  /** What this Thread may do without asking, named in AI settings. */
  readonly accessMode: ThreadAccessMode;
  /** The modes this Thread's engine can enforce, or null while it has not said. */
  readonly accessModes: readonly ThreadAccessMode[] | null;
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
  /** The engine's product name, so a refused access mode says which one refuses it. */
  readonly engineName: string;
  readonly driverKind?: string | undefined;
  readonly executionBlockedReason?: string | null;
  readonly highlightRequestId: string | null;
  readonly hostClient: HostClient;
  /** What the next message will run on, in the words the settings sheet uses. */
  readonly modelLabel: string;
  readonly model: HarnessModelDescriptor | null;
  readonly modelOptions: ModelSelection["options"];
  readonly mutationGate: ThreadMutationGate;
  /**
   * The page the person is looking at, included with the next message unless
   * they remove it. Removing it holds for this message and this page only.
   * Places put on the draft stand beside it.
   */
  readonly page?: BrowserPageContentPart | null;
  readonly onChangeModel: (conversation?: boolean) => void;
  /** This Thread's own actions, where no title menu carries them. */
  readonly conversationActions: readonly NativeMenuOption[];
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
  readonly stopRunId: string | null;
  readonly runStopping: boolean;
  /** Names what Stop stops, where more than one thing on screen can be stopped. */
  readonly stopLabel?: string;
  /** Why the model and access settings cannot be changed right now, or null. */
  readonly settingsDisabledReason: string | null;
  readonly threadId: string;
  /** The line under the bar while this Thread's account is out of plan capacity. */
  readonly usageNotice?: UsageLimitNotice | null;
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
  useSyncExternalStore(drafts.subscribe, drafts.getVersion);
  const draft = drafts.readDraft(deploymentId, userId, threadId);
  const dictated = drafts.readDictatedText(deploymentId, userId, threadId);
  const text = draft?.text ?? "";
  const dictation = useDictation();
  const dictationState = useSyncExternalStore(dictation.subscribe, dictation.getSnapshot);
  const instance = useId();
  const owner = JSON.stringify([deploymentId, userId, threadId, instance]);
  const currentOwner = useRef(owner);
  currentOwner.current = owner;
  const selection = useRef({ start: text.length, end: text.length });
  // The caret, as state only so an `@` it follows opens the reference picker.
  const [caret, setCaret] = useState(text.length);
  const speechView = dictationView(dictationState, owner);
  const preview = speechView.preview;
  const dictating = ["starting", "listening", "finishing"].includes(speechView.phase);
  const displayedText = preview?.text ?? text;
  const visible = useRef(false);
  const inView = usePaneInView();
  useFocusEffect(
    useCallback(() => {
      if (!inView) return;
      visible.current = true;
      return () => {
        visible.current = false;
        dictation.leave(owner);
      };
    }, [dictation, inView, owner]),
  );
  const quote = draft?.quote ?? null;
  const [sending, setSending] = useState(false);
  // What Send came to, beside the bar: a message that couldn't be written down here.
  const [failure, setFailure] = useState<ActionLineValue | null>(null);
  const stopAction = useScreenAction<string, void>(
    props.hostClient,
    `run-stop:${threadId}:${props.stopRunId ?? ""}`,
    {
      label: "stop this run",
      done: "stopped",
      // Stop ends the task's current work, whichever Run that is by the time it lands.
      execute: async () => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
        await props.hostClient.stopRun(threadId);
      },
      reconcile: async (runId) => {
        const detail = props.hostClient.getThreadTranscript(threadId)?.getSnapshot();
        if (!detail?.synchronized) return null;
        const running = detail.runQueue.some(
          (run) => run.id === runId && run.threadId === threadId,
        );
        return !running || runStopRequested(detail.entries, runId)
          ? { kind: "confirmed", value: undefined }
          : null;
      },
    },
  );
  const stopping = stopAction.running;
  // The fact that the run stopped can land just after the connection is back,
  // after the ready revision's check: it settles the line as it arrives.
  const { stopRunId } = props;
  const detail = useThreadTranscript(props.hostClient, threadId, props.observed ?? true);
  const stopEvidence =
    stopRunId !== null &&
    detail.synchronized &&
    (!detail.runQueue.some((run) => run.id === stopRunId && run.threadId === threadId) ||
      runStopRequested(detail.entries, stopRunId));
  const stopUnconfirmed = stopAction.state.outcome?.kind === "unconfirmed";
  const { reconcile: reconcileStop } = stopAction;
  useEffect(() => {
    if (stopUnconfirmed && stopEvidence) void reconcileStop();
  }, [reconcileStop, stopEvidence, stopUnconfirmed]);
  const reopenLine = useTaskDoneLine(threadId);
  const [draftFailure, setDraftFailure] = useState<string | null>(null);
  const draftNotice = drafts.readDraftUnsaved(deploymentId, userId, threadId)
    ? "This draft could not be saved on this phone."
    : draftFailure;
  const [focused, setFocused] = useState(false);
  const input = useRef<ComposerEditorHandle>(null);
  // Out of view, the field lets go of the keyboard: nothing is typed where it
  // cannot be seen.
  useEffect(() => {
    if (!inView) input.current?.blur();
  }, [inView]);
  const { fontScale } = useWindowDimensions();
  // Roughly six lines at the default text size before the field scrolls inside
  // itself. It is a height rather than a line count because the field's lines
  // are the font's own, and it grows with Dynamic Type as far as they may.
  const fieldMaxHeight =
    type.body.lineHeight * 6 * Math.min(fontScale, controlFontScaleLimit) + fieldPadding * 2;
  /**
   * A menu or a sheet this bar raised is on screen. It takes the field's focus
   * with it, and without this the row holding the control that opened it would
   * leave while the menu was still anchored to it.
   */
  const [presenting, setPresenting] = useState(false);
  /** "Tabs & Apps…" is open over the bar. */
  const [sheetOpen, setSheetOpen] = useState(false);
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
  const places = useDraftPlaces({
    deploymentId,
    draftKey: threadId,
    drafts,
    hostClient,
    offered: props.page ?? null,
    userId,
  });
  const attachmentsReady =
    staged.items.every((item) => draftAttachmentPart(item) !== null) && !places.reading;

  // A Host with quiet-tasks-v1 reopens a Done task when it is written to.
  const done = useHostSelector(hostClient, (snapshot) =>
    snapshot.threads.find((thread) => thread.id === threadId)?.doneAt != null
      ? snapshot.quietTasksAvailable === true
        ? "reopens"
        : "closed"
      : null,
  );
  const readOnly = done === "closed" || (props.readOnly ?? false);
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
  // Which control the bar shows, and whether its settings row is open, is
  // arithmetic over the state above — including the rule that keeps one message
  // in flight at a time, because a second claim would be a second key for a
  // Thread that has not answered the first.
  const voiceReady = useVoiceAvailable() && props.voice === true;
  const view = composerView({
    attachments: staged.items.length + places.chosen,
    attachmentsReady,
    canRespond: outbox !== null,
    disabledReason: props.disabledReason,
    focused,
    pendingCommand: false,
    presenting: presenting || sheetOpen,
    quote: quote !== null,
    readOnly,
    running: props.running,
    sending,
    text: displayedText,
    textHidden,
    voice: voiceReady,
  });
  const canSend = view.canSend || (dictating && !disabled && !sending && attachmentsReady);
  // A typed `@` offers references to put in the words, until the caret leaves it.
  const referenceQuery =
    focused && !dictating && !disabled && !textHidden && !answering
      ? activeReferenceQuery(displayedText, caret)
      : null;
  // Read when the picker opens and as the query narrows; nothing subscribes while it is closed.
  const referenceSections =
    referenceQuery === null
      ? []
      : [
          placeReferenceSection(places, referenceQuery.query),
          ...personalReferenceSections(hostClient.getSnapshot(), referenceQuery.query, threadId),
        ];
  const changeText = (next: string): void => {
    draftText.current = next;
    void drafts.writeDraft(deploymentId, userId, threadId, next).catch(() => undefined);
  };
  // Dictation shows its words in the field without making them the draft or an undo
  // step; when it ends the field returns to the draft, with the words if they were kept.
  const committedSelection = useRef<{ text: string; start: number; end: number } | null>(null);
  const dictationBase = useRef(selection.current);
  const previewing = useRef(false);
  useEffect(() => {
    const editor = input.current;
    if (preview) {
      previewing.current = true;
      selection.current = preview.selection;
      editor?.preview({ ...editor.readSnapshot(), composing: false, ...preview });
      return;
    }
    if (!previewing.current) return;
    previewing.current = false;
    const committed = committedSelection.current;
    committedSelection.current = null;
    const next = draftText.current;
    const at = committed?.text === next ? committed : dictationBase.current;
    if (editor === null) return;
    editor.restore({
      composing: false,
      generation: editor.readSnapshot().generation,
      selection: { start: Math.min(at.start, next.length), end: Math.min(at.end, next.length) },
      text: next,
    });
  }, [preview?.text]);
  useEffect(() => {
    if (readOnly || textHidden || answering) dictation.leave(owner);
  }, [readOnly, textHidden, answering, dictation, owner]);
  const phase = speechView.phase;
  const notice = speechView.notice?.message ?? null;
  const previousPhase = useRef(phase);
  useEffect(() => {
    const previous = previousPhase.current;
    previousPhase.current = phase;
    if (!visible.current) return;
    if (phase === "idle" && previous !== "idle" && previous !== "downloading" && notice === null)
      AccessibilityInfo.announceForAccessibility(dictationLabels.stopped);
    if (phase === "listening") {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      AccessibilityInfo.announceForAccessibility(dictationLabels.listening);
    } else if (phase === "starting")
      AccessibilityInfo.announceForAccessibility(dictationLabels.starting);
    else if (phase === "finishing")
      AccessibilityInfo.announceForAccessibility(dictationLabels.finishing);
    else if (phase === "downloading")
      AccessibilityInfo.announceForAccessibility("Downloading language for dictation");
  }, [phase]);
  useEffect(() => {
    if (notice && visible.current) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);
  // While voice holds the microphone, dictation steps aside on every composer.
  const voiceOn = useVoiceOn();
  const dictationSave = useRef<Promise<boolean> | null>(null);
  const startDictation = (): void => {
    if (voiceOn) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const target = drafts.captureEdit(deploymentId, userId, threadId);
    dictationSave.current = null;
    let readText = "";
    dictation.start({
      owner,
      read: () => {
        dictationBase.current = selection.current;
        return {
          text: (readText = drafts.readDraft(deploymentId, userId, threadId)?.text ?? ""),
          selection: selection.current,
        };
      },
      commit: (next, caret, transcript) => {
        selection.current = caret;
        if (mounted.current && currentOwner.current === owner)
          committedSelection.current = { text: next, ...caret };
        dictationSave.current = drafts.keepDictation(target, readText, next, transcript);
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      },
    });
  };
  const editText = (next: string): void => {
    changeText(next);
    dictation.release(owner);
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

  const returnHint = useHostSelector(
    hostClient,
    (snapshot) => snapshot.threads.find((thread) => thread.id === threadId)?.returnHint,
  );
  const compactionOffer = useCompactionOffer(
    returnHint,
    `${deploymentId}/${userId}/${threadId}`,
    useMobileClient().usageNotices,
  );
  const sendMessage = async (
    scope: ClientScope,
    sourceText: string,
    choice?: import("@opensteer/core").CompactionSendChoice,
  ): Promise<void> => {
    if (
      !canSend ||
      inFlight.current ||
      (sourceText.trim() === "" && staged.items.length === 0 && places.chosen === 0)
    )
      return;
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
      const id = await enqueueDraftReply(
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
          delivery: "queue",
          idempotencyKey: mutationIdempotencyKey("message"),
          ...(choice || compactionOffer.visible ? { compaction: choice ?? "compactFirst" } : {}),
          ...(quote ? { quotedMessageId: quote.messageId } : {}),
        },
        {
          revision,
          assertCurrent,
          bindDraft: () => drafts.bindReply(scope, threadId, revision),
          localAttachmentUris: carried.map((item) => item.localUri),
        },
      );
      void notifications.registration.afterSuccessfulSend();
      const cleared = await drafts
        .consumeReply(deploymentId, userId, threadId, revision)
        .catch(() => false);
      if (!cleared) return;
      void outbox.forgetHandoff(scope, id).catch(() => {});
      // Felt as it is written down, which is when the transcript draws it.
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      if (choice === "keepFullHistory") compactionOffer.dismiss();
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
  const send = async (choice?: import("@opensteer/core").CompactionSendChoice): Promise<void> => {
    if (finishingSend.current) return;
    const scope = hostClient.connection.getSnapshot().scope;
    if (!scope) {
      setFailure(issueLine({ code: "sign-in" }, `send:${Date.now()}`));
      return;
    }
    finishingSend.current = true;
    try {
      const generation = input.current?.readSnapshot().generation ?? null;
      const result = dictating ? await dictation.stop(owner) : { kind: "idle" as const };
      if (result.kind === "failed" || result.kind === "aborted" || !mounted.current) return;
      if (result.kind === "committed" && !(await dictationSave.current)) return;
      let words = result.kind === "committed" ? result.text : draftText.current;
      // The field's last keystroke, or an autocorrection the tap on Send accepted, can
      // still be on its way to React: read what the field holds now.
      if (result.kind !== "committed" && input.current !== null && generation !== null) {
        const flushed = await input.current.flushPendingInput(generation).catch(() => null);
        if (flushed === null || flushed.composing) return;
        words = flushed.text;
      }
      if (!mounted.current || !visible.current || !latestSend.current.canSend) return;
      await latestSend.current.sendMessage(scope, words, choice);
    } finally {
      finishingSend.current = false;
    }
  };

  const stop = async (): Promise<void> => {
    if (stopping || props.runStopping || !props.stopRunId) return;
    await stopAction.run(props.stopRunId);
  };

  // Not the connection: offline, an answer is tapped and said not to have gone out.
  const canStartRequestResponse = (): boolean =>
    !readOnly && props.disabledReason === null && !inFlight.current;

  const requestDisabledReason = readOnly
    ? "This thread is archived."
    : props.disabledReason !== null
      ? props.disabledReason
      : sending
        ? "Finish sending your message before responding."
        : null;

  const hold = useCallback(() => setPresenting(true), []);
  const settle = useCallback(() => setPresenting(false), []);

  const cannotAttach = disabled || textHidden || staged.items.length >= attachmentMessageMaxCount;
  // Media first, then the places the message can carry, then this Thread's own.
  const menuSections: readonly NativeMenuSection[] = [
    [
      {
        disabled: cannotAttach,
        icon: "photo",
        id: "attach-photo",
        label: "Photo Library…",
        onPress: () => void staged.pick("photo"),
      },
      {
        disabled: cannotAttach,
        icon: "paperclip",
        id: "attach-file",
        label: "Choose File…",
        onPress: () => void staged.pick("file"),
      },
    ],
    placeMenuOptions(places, () => setSheetOpen(true), disabled || textHidden),
    [
      {
        icon: "gearshape",
        id: "model",
        label: props.variant === "conversation" ? "AI settings" : "Change model…",
        onPress: () => props.onChangeModel(),
      },
      ...props.conversationActions,
      ...(props.running
        ? [
            {
              destructive: true,
              icon: "stop.fill" as const,
              id: "stop",
              label: props.stopLabel ?? "Stop run",
              onPress: () => void stop(),
            } satisfies NativeMenuOption,
          ]
        : []),
    ],
  ];

  const shelf = useComposerShelf({
    places: view.readOnly ? null : places,
    quote: view.readOnly ? null : quote,
    sending,
    staged,
  });
  const firstPlace = view.readOnly ? undefined : places.shown[0];
  if (done === "closed")
    return (
      <View style={styles.dock}>
        <View style={styles.done}>
          <AppText role="secondary">This task is Done · </AppText>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Reopen"
            style={styles.reopen}
            onPress={() => setTaskDone(hostClient, threadId, false)}
          >
            <AppText role="secondary" style={type.secondaryMedium}>
              Reopen
            </AppText>
          </Pressable>
        </View>
        {reopenLine === null ? null : <ActionLine line={reopenLine} />}
      </View>
    );
  return (
    <View style={styles.dock}>
      {props.onMoreRequests ? (
        <Pressable accessibilityRole="button" onPress={props.onMoreRequests}>
          <AppText role="caption">Show more requests</AppText>
        </Pressable>
      ) : null}
      {surface === null ? null : commandCard !== null ? (
        <Animated.View entering={appear}>
          <CommandRequestCard
            deploymentId={deploymentId}
            disabled={!props.canRespond || requestDisabledReason !== null}
            highlighted={surface.request.id === props.highlightRequestId}
            hostClient={hostClient}
            key={surface.request.id}
            request={surface.request}
            view={commandCard}
          />
        </Animated.View>
      ) : question !== null ? (
        <Animated.View entering={appear}>
          <QuestionRequestCard
            canRespond={props.canRespond}
            canStartResponse={canStartRequestResponse}
            composer={answering ? "answer" : "message"}
            deploymentId={deploymentId}
            disabledReason={requestDisabledReason}
            highlighted={question.request.id === props.highlightRequestId}
            hostClient={hostClient}
            key={question.request.id}
            mutationGate={props.mutationGate}
            {...(answering
              ? holdsDraft
                ? { onBackToMessage: () => setAnswerInstead(null) }
                : {}
              : { onAnswerHere: () => setAnswerInstead(question.request.id) })}
            surface={question}
          />
        </Animated.View>
      ) : (
        <Animated.View entering={appear}>
          <RequestCard
            canRespond={props.canRespond}
            deploymentId={deploymentId}
            highlighted={surface.request.id === props.highlightRequestId}
            onPresent={hold}
            onSettle={settle}
            canStartResponse={canStartRequestResponse}
            disabledReason={requestDisabledReason}
            hostClient={props.hostClient}
            key={surface.request.id}
            mutationGate={props.mutationGate}
            surface={surface}
          />
        </Animated.View>
      )}
      {failure === null ? null : (
        <View style={styles.failure}>
          <ActionLine line={failure} onDismiss={() => setFailure(null)} />
        </View>
      )}
      {stopAction.line === null ? null : (
        <View style={styles.failure}>
          <ActionLine line={stopAction.line} onDismiss={stopAction.dismiss} />
        </View>
      )}
      {draftNotice === null ? null : (
        <Animated.View entering={enter} exiting={exit} style={styles.failure}>
          <AppText role="secondary" tone="danger">
            {draftNotice}
          </AppText>
        </Animated.View>
      )}
      {dictated === null ? null : (
        <View style={styles.failure}>
          <ActionLine
            line={{
              ...issueLine(
                { code: "dictation-recovered", ...(dictated.unsaved ? { reason: "unsaved" } : {}) },
                `dictation:${threadId}`,
              ),
              link: {
                label: "Copy",
                accessibilityLabel: "Copy dictated text",
                onPress: () => {
                  setDraftFailure(null);
                  void setStringAsync(dictated.text).catch(() =>
                    setDraftFailure(
                      presentClientIssue({ code: "rejected", action: "copy dictated text" }).title,
                    ),
                  );
                },
              },
            }}
          />
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setDraftFailure(null);
              void drafts
                .discardDictatedText(deploymentId, userId, threadId)
                .catch(() => setDraftFailure(presentClientIssue({ code: "draft-unsaved" }).title));
            }}
          >
            <AppText role="caption" tone="soft">
              Discard dictated text
            </AppText>
          </Pressable>
        </View>
      )}
      {done === "reopens" ? (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.doneHint}
          tone="muted"
        >
          Done · Sending reopens it
        </AppText>
      ) : null}
      {compactionOffer.visible && !answering ? (
        <View style={{ padding: space[14] }}>
          <AppText role="caption" tone="muted">
            {compactionOfferText}
          </AppText>
          <Pressable
            accessibilityRole="button"
            disabled={!canSend}
            onPress={() => void send("compactFirst")}
            style={{ minHeight: touchTarget, justifyContent: "center" }}
          >
            <AppText role="caption">Summarize and send</AppText>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!canSend}
            onPress={() => void send("keepFullHistory")}
            style={{ minHeight: touchTarget, justifyContent: "center" }}
          >
            <AppText role="caption">Send with full history</AppText>
          </Pressable>
        </View>
      ) : null}
      {referenceQuery === null ? null : (
        <ComposerReferencePicker
          hostClient={hostClient}
          onPick={(row) => {
            if (row.kind === "place") {
              clearReference(input.current, referenceQuery, caret);
              places.add([row.place]);
            } else insertReference(input.current, referenceQuery, caret, row.markdown);
          }}
          sections={referenceSections}
        />
      )}
      {sheetOpen ? <PlaceSheet onClose={() => setSheetOpen(false)} places={places} /> : null}
      <DictationStatus controller={dictation} snapshot={dictationState} owner={owner} />
      <VoiceDock />
      {answering ? (
        <AnswerBar
          canRespond={props.canRespond}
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
          // What the message carries stands above the words once the bar opens.
          // At rest the capsule's one line belongs to the words; a page it
          // picked up by itself is only its mark there, and the placeholder names it.
          {...(view.readOnly
            ? {}
            : {
                shelf: (
                  <ComposerShelf
                    disabled={disabled}
                    hostClient={hostClient}
                    onDismissNotice={() => {
                      staged.dismissNotice();
                      places.dismissError();
                    }}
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
          {...(firstPlace?.auto === true
            ? { restLeading: <RestMark hostClient={hostClient} icon={firstPlace.icon} /> }
            : {})}
          {...(view.readOnly
            ? {}
            : {
                leading: (
                  <View style={styles.leading}>
                    <NativeMenu
                      accessibilityHint="Attach photos, files, tabs or apps, change the model, and what else can be done here"
                      accessibilityLabel="Thread actions"
                      onPresent={hold}
                      onSettle={settle}
                      options={menuSections}
                    >
                      <ComposerGlyph icon="plus" />
                    </NativeMenu>
                    {view.shape === "rounded" && view.showField && !textHidden ? (
                      <Pressable
                        accessibilityHint="Puts a link to a task, automation or computer in your message"
                        accessibilityLabel="Add a reference"
                        accessibilityRole="button"
                        disabled={disabled}
                        onPress={() => startReference(input.current)}
                      >
                        <ComposerGlyph icon="at" muted={disabled} />
                      </Pressable>
                    ) : null}
                  </View>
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
              // The lane, not the field, is what is centred against the controls:
              // a single line of any Dynamic Type size sits level with them, and
              // a tap in the lane's margin still reaches the field.
              <Pressable
                accessible={false}
                onPress={() => input.current?.focus()}
                // A touch that reaches the field is proof no menu is over it any
                // more: iOS gives no dismissal event for a native menu, and this
                // is the moment the bar can stop holding its shape for one.
                onTouchStart={settle}
                style={styles.lane}
              >
                <ComposerEditor
                  accessibilityLabel="Message"
                  maxHeight={fieldMaxHeight}
                  maxImageBytes={attachmentMaxBytes}
                  onBlur={() => setFocused(false)}
                  onChangeText={editText}
                  onFocus={() => {
                    setFocused(true);
                    settle();
                  }}
                  onPasteImages={(pasted) => void staged.paste(pasted)}
                  draftPasteTarget={staged.pasteTarget}
                  onSelectionChange={(next) => {
                    selection.current = next;
                    setCaret(next.start);
                  }}
                  paddingVertical={fieldPadding}
                  placeholder={
                    firstPlace === undefined ? props.placeholder : askAbout(firstPlace.kind)
                  }
                  ref={input}
                  value={text}
                />
              </Pressable>
            ) : (
              // The open Request is answered by choosing, so the bar holds only
              // its controls — and still holds the line they sit on.
              <View style={styles.spacer} />
            )
          }
          {...(view.action === null
            ? {}
            : {
                action: (
                  <View style={{ flexDirection: "row" }}>
                    {!dictating && !voiceOn ? (
                      <DictationMic
                        controller={dictation}
                        snapshot={dictationState}
                        owner={owner}
                        disabled={readOnly || textHidden}
                        onStart={startDictation}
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
                            busy={stopping || props.runStopping}
                            disabled={stopping || props.runStopping}
                            kind="stop"
                            label={props.stopLabel ?? "Stop this run"}
                            onPress={() => void stop()}
                          />
                        ) : (
                          <ComposerAction
                            busy={sending}
                            disabled={!canSend}
                            kind="send"
                            label={
                              sending
                                ? "Sending"
                                : compactionOffer.visible
                                  ? "Summarize and send"
                                  : "Send message"
                            }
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
                    canSend={canSend}
                    controller={dictation}
                    onSend={() => void send()}
                    owner={owner}
                    snapshot={dictationState}
                  />
                ),
              }
            : view.showPills
              ? {
                  accessory: (
                    <View>
                      <ComposerPills
                        accessMode={props.accessMode}
                        accessModes={props.accessModes}
                        disabledReason={props.settingsDisabledReason}
                        blockedReason={props.executionBlockedReason}
                        driverKind={props.driverKind}
                        engineName={props.engineName}
                        modelLabel={props.modelLabel}
                        model={props.model}
                        modelOptions={props.modelOptions}
                        onOpenModel={() => props.onChangeModel()}
                        onPresent={hold}
                      />
                    </View>
                  ),
                }
              : {})}
        />
      )}
      {view.readOnly ? null : (
        <UsageNotice notice={props.usageNotice ?? null} onOpen={props.onChangeModel} />
      )}
    </View>
  );
}

/**
 * The field's padding, the same above and below. One 24-point body line plus
 * this on each side fills the 36-point lane, so a wrapped last line stays level
 * with the controls the way the first line is.
 */
const fieldPadding = space[6];

const styles = StyleSheet.create({
  done: { alignItems: "center", flexDirection: "row", paddingHorizontal: space[16] },
  doneHint: { paddingHorizontal: space[16] },
  reopen: { minHeight: touchTarget, justifyContent: "center", paddingHorizontal: space[8] },
  archived: {
    flex: 1,
    justifyContent: "center",
    minHeight: composerLaneHeight,
    paddingHorizontal: space[6],
  },
  disabled: { opacity: 0.45 },
  leading: { flexDirection: "row" },
  dock: { gap: space[8] },
  failure: { paddingHorizontal: space[12] },
  lane: { flex: 1, justifyContent: "center", minHeight: composerLaneHeight },
  spacer: { flex: 1, minHeight: composerLaneHeight },
});
