import { useDockFocus } from "../shell/use-dock-focus.js";
import { clientScopeKey, type ClientScope } from "@opensteer/client/connections";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { presentClientIssue } from "@opensteer/client/feedback";
import { hostMessageOutbox } from "@opensteer/client/host";
import { useHomeSuggestions, VoiceContext } from "@opensteer/client/react";
import { VoiceDock, VoiceMic } from "../voice/controls.js";
import { useVoiceAvailable } from "../voice/use-voice-value.js";
import { DictationRecovery, useComposerDictation } from "../dictation/composer-dictation.js";
import { DictationBar, DictationMic, DictationStatus } from "../dictation/controls.js";
import { dictationView } from "@opensteer/client/dictation";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import { ComposerField, shelfNeedsAttention, useComposerRoom } from "./composer-field.js";
import {
  activeReferenceQuery,
  clearReference,
  ComposerReferencePicker,
  insertReference,
  personalReferenceSections,
  startReference,
} from "../ui/composer-reference-picker.js";
import {
  accountGettingReady,
  accessModeConflict,
  isPlacementPending,
  placementForSelection,
  pageStarters,
  preparingPlacement,
  resolveComposerExecution,
  usageLimitNotice,
  type ExecutionSelection,
  type HostClient,
  type HostSnapshot,
  type TaskStarter,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { attachmentMaxBytes, type PlaceContentPart, type ThreadAccessMode } from "@opensteer/core";
import { useIsFocused } from "@react-navigation/native";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type RefreshControlProps,
  type ScrollViewInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import type {
  TaskStartRecord,
  TaskStartParameters,
  ThreadDraftQuote,
  ThreadDraftStore,
} from "../client/thread-drafts.js";
import {
  copyFirstMessageDraftFileToThread,
  type AttachmentDraftScope,
  type FirstMessageAttachmentDraftScope,
} from "../platform/attachment-draft-files.js";
import {
  color,
  controlFontScaleLimit,
  material,
  pillHeight,
  radius,
  space,
  touchTarget,
  type,
} from "../theme.js";
import { computerOptions, type HomeComputerChoice } from "../home/computer-options.js";
import { useHomeStage } from "../home/home-stage.js";
import { ComposerAction } from "../ui/composer-action.js";
import { AppText, DisplayTitle, type HeroSize } from "../ui/primitives.js";
import { usePaneInView } from "../ui/pane.js";
import { Symbol } from "../ui/symbol.js";
import { ComposerPills } from "./composer-pills.js";
import { accountRecovery } from "./settings/settings-controller.js";
import { UsageNotice } from "./usage-notice.js";
import { ComposerBar, ComposerGlyph } from "./composer-bar.js";
import type { NativeMenuOption } from "./composer-menu.js";
import {
  ComposerDockLayout,
  ComposerDockRow,
  DockScrollView,
  dockOffset,
  useComposerMenu,
  useDockKeyboard,
} from "./composer-dock.js";
import { NativeMenu, type NativeMenuSection } from "./composer-menu.js";
import { ComposerShelf } from "./shelf/composer-shelf.js";
import { PlaceSheet } from "./shelf/place-sheet.js";
import { placeMenuOptions, placeReferenceSection } from "./shelf/place-menu.js";
import { askAbout, RestMark } from "./shelf/shelf-lane.js";
import { useComposerShelf, type DraftPlaces } from "./shelf/use-composer-shelf.js";
import {
  attachmentKey,
  draftAttachmentPart,
  forgetDraftFiles,
  type DraftAttachments,
} from "./draft-attachments.js";
import {
  beginFirstMessagePickerAttempt,
  cancelFirstMessagePickerAttempt,
} from "./first-message-picker-attempt.js";
import { type ActionLineValue } from "../ui/action-line.js";

/**
 * A first message: words written before the task they start exists.
 *
 * Home's composer is a new task's first message: a real draft and a real
 * choice of AI, kept on this phone under a reserved key until the Host has
 * made the task, and then handed to that task's own composer, which sends it
 * exactly as written under the key it was claimed with.
 */

/** Which AI a first message would start its task on. */
export interface FirstMessageExecution {
  readonly accessMode: ThreadAccessMode;
  readonly accessReason: string | null;
  readonly environmentId: string | null;
  readonly placements: readonly ThreadPlacementOption[];
  /** The placements that can run right now. */
  readonly runnable: readonly ThreadPlacementOption[];
  /** What sending would start on, or null while that is a question. */
  readonly selection: ExecutionSelection | null;
  /**
   * A remembered choice that no longer runs. It stays named rather than being
   * replaced: the person chose that account, and silence reads as losing it.
   */
  readonly blocked: ExecutionSelection | null;
  /** Where that choice runs, while its account is still here. */
  readonly blockedPlacement: ThreadPlacementOption | null;
}

export function firstMessageExecution(
  snapshot: Pick<HostSnapshot, "environments" | "executionPreferences" | "harnesses"> &
    Partial<Pick<HostSnapshot, "machines">>,
  chosen: ExecutionSelection | null = null,
  chosenEnvironmentId: string | null = null,
): FirstMessageExecution {
  const resolved = resolveComposerExecution({
    chosen,
    chosenEnvironmentId,
    environments: snapshot.environments,
    executionPreferences: snapshot.executionPreferences,
    harnesses: snapshot.harnesses,
    ...(snapshot.machines ? { machines: snapshot.machines } : {}),
  });
  return {
    accessMode: snapshot.executionPreferences.accessMode,
    accessReason:
      resolved.selectedPlacement === null
        ? null
        : accessModeConflict(snapshot.executionPreferences.accessMode, resolved.selectedPlacement),
    blocked: resolved.blocked,
    blockedPlacement: resolved.blockedPlacement,
    environmentId: resolved.environmentId,
    placements: resolved.placements,
    runnable: resolved.runnable,
    selection: resolved.selection,
  };
}

/** The chosen model as the reader knows it, falling back to its own id. */
export function executionLabel(
  placements: readonly ThreadPlacementOption[],
  selection: ExecutionSelection,
): string {
  const placement = placements.find(
    (candidate) =>
      candidate.environmentId === selection.environmentId &&
      candidate.harnessInstanceId === selection.harnessInstanceId,
  );
  const model = placement?.models.find(
    (candidate) =>
      candidate.providerId === selection.modelSelection.providerId &&
      candidate.modelId === selection.modelSelection.modelId,
  );
  return model?.displayName ?? selection.modelSelection.modelId;
}

/**
 * Why a first message cannot be sent yet, or null when it can. `choose` is the
 * one reason sending itself can answer, by asking which AI; every other one is
 * waited out or fixed elsewhere.
 */
export interface FirstMessageBlocker {
  readonly choose: boolean;
  /** A background account check needs no action in the toolbar. */
  readonly checking?: true;
  readonly reason: string;
}

const filesWaitReason = presentClientIssue({ code: "preparation-required" }).detail ?? "";

export function firstMessageBlocker(input: {
  readonly attachmentsReady: boolean;
  /** The first accounts read has landed; before it, none listed means not known yet. */
  readonly accountsKnown?: boolean;
  readonly execution: FirstMessageExecution;
}): FirstMessageBlocker | null {
  const wait = (reason: string): FirstMessageBlocker => ({ choose: false, reason });
  const { blocked, blockedPlacement, placements, runnable, selection } = input.execution;
  if (runnable.length === 0 && input.accountsKnown === false)
    return {
      choose: false,
      checking: true,
      reason: "Checking your AI accounts. What you write here is kept.",
    };
  if (runnable.length === 0) {
    // An account getting ready, as one does after its computer starts, is
    // only a wait: naming it keeps the person from hunting for a fault. Their
    // own choice is the one they wait for; another getting ready would not
    // let them send.
    const preparing =
      blocked === null
        ? preparingPlacement(placements)
        : blockedPlacement?.availability === "preparing"
          ? blockedPlacement
          : null;
    if (preparing !== null) {
      return {
        choose: false,
        checking: true,
        reason: `${accountGettingReady(preparing.accountName)}. You can send as soon as it is done. What you write here is kept.`,
      };
    }
    if (blockedPlacement !== null)
      return wait(`${blockedPlacement.accountName}: ${blockedPlacement.detail}`);
    if (blocked !== null)
      return wait("The chosen AI account is no longer here. Choose another AI to start.");
    const signIn = placements.find(
      (placement) =>
        placement.environmentId === input.execution.environmentId &&
        accountRecovery(placement) === "sign-in",
    );
    if (signIn)
      return wait(
        `Tap the message field, then Choose AI to sign in on ${signIn.whereLabel}. What you write here is kept.`,
      );
    return wait(
      "Connect an AI account in Opensteer on your computer or the web to start. What you write here is kept.",
    );
  }
  if (blockedPlacement !== null) {
    return {
      choose: true,
      reason:
        blockedPlacement.availability === "preparing"
          ? `${accountGettingReady(blockedPlacement.accountName)}. Wait for it, or choose another AI to start.`
          : blockedPlacement.available
            ? `${blockedPlacement.accountName} no longer offers ${blocked?.modelSelection.modelId}. Choose another model to start.`
            : `${blockedPlacement.accountName}: ${blockedPlacement.detail}. Choose another AI to start.`,
    };
  }
  if (selection === null) {
    return {
      choose: true,
      reason: "Choose which AI runs this task to start.",
    };
  }
  if (input.execution.accessReason !== null) return wait(input.execution.accessReason);
  if (!input.attachmentsReady) return wait(filesWaitReason);
  return null;
}

/**
 * Writes the message to this phone under the first message's own key, before
 * anything is asked of the Host, and reads back exactly what was written. The
 * files it carries leave the strip: they are the message's now.
 */
export async function claimFirstMessage(input: {
  /** The places the message includes: what Ask, `+`, `@` or the places sheet put on it. */
  readonly places?: readonly PlaceContentPart[];
  readonly deploymentId: string;
  readonly draftKey: string;
  readonly draftRevision: string | null;
  readonly drafts: ThreadDraftStore;
  readonly idempotencyKey: string;
  readonly quote: ThreadDraftQuote | null;
  readonly ownerScope: string;
  readonly staged: DraftAttachments;
  readonly start?: TaskStartParameters;
  readonly text: string;
  readonly userId: string;
}): Promise<TaskStartRecord> {
  const carried = input.staged.items;
  const attachments = carried.flatMap((item) => {
    const part = draftAttachmentPart(item);
    return part === null ? [] : [part];
  });
  if (attachments.length !== carried.length) {
    throw new Error("Waiting for your files to finish uploading.");
  }
  await input.drafts.claimTaskStart(
    input.deploymentId,
    input.userId,
    input.draftKey,
    {
      ...(attachments.length > 0
        ? { attachments, localUris: carried.map((item) => item.localUri) }
        : {}),
      ...(input.places?.length ? { places: [...input.places] } : {}),
      idempotencyKey: input.idempotencyKey,
      ownerScope: input.ownerScope,
      // Only the source id travels: the Host resolves the quoted update under
      // this reader's authority, never from an excerpt.
      ...(input.quote === null ? {} : { quotedMessageId: input.quote.messageId }),
      ...(input.start === undefined ? {} : { start: input.start }),
      text: input.text,
      threadId: input.draftKey,
    },
    input.draftRevision,
  );
  const claimed = input.drafts.readTaskStart(input.deploymentId, input.userId, input.draftKey);
  if (claimed === null) throw new Error("Your message was not saved on this phone.");
  input.staged.release(carried.map(attachmentKey));
  return claimed;
}

/**
 * Hands a claimed first message to the Thread it started, whose composer
 * sends it as it opens, under the very same key.
 *
 * That Thread's composer will open, upload and delete these files under its
 * own id, so it gets copies of its own. Each copy names the same destination
 * every time and the originals are kept until the Thread holds the message: a
 * failure anywhere here is retried, not lost. Answers with the message as the
 * Thread now owes it.
 */
export async function handOverFirstMessage(input: {
  readonly claimed: TaskStartRecord;
  readonly scope: ClientScope;
  readonly hostClient: HostClient;
  readonly deploymentId: string;
  readonly draftKey: string;
  readonly drafts: ThreadDraftStore;
  readonly files: FirstMessageAttachmentDraftScope;
  /**
   * Leave the source screen. Called once the destination holds the message
   * and before the source's copy is cleared: cleared first, the source would
   * draw its empty starter again for a frame on the way out. It may wait for
   * the source to finish showing what was sent before it leaves.
   */
  readonly onReady: () => void | Promise<void>;
  readonly threadId: string;
  readonly userId: string;
}): Promise<TaskStartRecord> {
  const { claimed, deploymentId, drafts, scope, threadId, userId } = input;
  const scopeKey = clientScopeKey(scope);
  const assertCurrent = () => {
    if (
      claimed.ownerScope !== scopeKey ||
      clientScopeKey(input.hostClient.connection.getSnapshot().scope) !== scopeKey ||
      drafts.readTaskStart(deploymentId, userId, input.draftKey)?.idempotencyKey !==
        claimed.idempotencyKey
    )
      throw new Error("This message belongs to another sign-in.");
  };
  const outbox = hostMessageOutbox(input.hostClient);
  if (!outbox) throw new Error("Message storage is unavailable.");
  assertCurrent();
  const firstUris = claimed.localUris;
  let threadUris: (string | null)[] | undefined;
  if (!(await outbox.hasHandoff(scope, claimed.idempotencyKey))) {
    assertCurrent();
    const threadFiles: AttachmentDraftScope = { deploymentId, threadId, userId };
    threadUris = firstUris && (await copyFiles(input.files, threadFiles, firstUris));
    assertCurrent();
    await outbox.enqueue(
      {
        type: "thread.sendMessage",
        threadId,
        delivery: claimed.delivery,
        idempotencyKey: claimed.idempotencyKey,
        content: [
          ...(claimed.text ? [{ type: "text" as const, text: claimed.text }] : []),
          ...(claimed.places ?? []),
          ...(claimed.attachments ?? []),
        ],
        ...(claimed.compaction ? { compaction: claimed.compaction } : {}),
        ...(claimed.quotedMessageId ? { quotedMessageId: claimed.quotedMessageId } : {}),
      },
      {
        assertCurrent,
        expectedLogin: scope,
        handoff: true,
        ...(threadUris ? { localAttachmentUris: threadUris } : {}),
      },
    );
  }
  assertCurrent();
  const owed = { ...claimed, threadId, ...(threadUris ? { localUris: threadUris } : {}) };
  await input.onReady();
  const cleared = await drafts.clearTaskStart(
    deploymentId,
    userId,
    input.draftKey,
    claimed.idempotencyKey,
  );
  if (cleared) {
    forgetDraftFiles(input.files, firstUris ?? []);
    await outbox.forgetHandoff(scope, claimed.idempotencyKey).catch(() => {});
  }
  return owed;
}

/**
 * The Thread's own copies of the files, in the message's order. One at a
 * time, so a phone low on space fails on one file rather than part of every
 * file. A null stays null: that file is the Host's alone and travels by
 * reference.
 */
async function copyFiles(
  from: FirstMessageAttachmentDraftScope,
  to: AttachmentDraftScope,
  localUris: readonly (string | null)[],
): Promise<(string | null)[]> {
  const copied: (string | null)[] = [];
  for (const localUri of localUris) {
    copied.push(
      localUri === null ? null : await copyFirstMessageDraftFileToThread(from, to, localUri),
    );
  }
  return copied;
}

/**
 * Where a new task runs, when there is more than one computer to choose: a section of the bar's
 * own `+` menu, and, while the chosen one is not the main computer, its name as a quiet pill
 * beside the model while the bar is open, so a task never starts somewhere unseen.
 */
export interface FirstMessageComputers {
  readonly choice: HomeComputerChoice;
  /** The chosen computer's name while it is not the main computer; null while it is. */
  readonly away: string | null;
}

/**
 * The screen a first message is written on: what to ask, above, scrolling;
 * the composer docked below, where every later message is written too.
 *
 * The bar rests as the one-line capsule whatever the draft holds — `+`, the
 * placeholder or the draft's first line, the microphone — so on a root the tab
 * dock can always stand beside it. It opens into its two rows only while it is
 * in use: the field focused, dictation running, or a menu or sheet of its own
 * up; or while what it carries needs to be seen, a file uploading or a reason
 * Send waits. While it is open on a root the dock steps aside and the bar takes
 * the row's whole width (`useTabDockYield`).
 *
 * Until it is sent, what scrolls is a stage. The invitation stands at the
 * optical centre of the room above the dock, a little above the middle (the
 * room splits 0.78 above it to 1 below), or halfway between a card pinned at
 * the top and the dock; when there is less room than it needs, both shares
 * shrink to their minimum and it scrolls. The ways to begin sit in the dock,
 * where the thumb is, while the bar rests as the thread's own capsule.
 *
 * As Tasks it may be a list instead (`list`): what scrolls starts at the top,
 * under the bar, and nothing is offered in the dock.
 */
export function FirstMessageComposer(props: {
  /** Where a voice call that can't start says so. */
  readonly onVoiceLine?: (line: ActionLineValue | null) => void;
  /** Opens the keyboard as it appears: set where writing is why it opened. */
  readonly autoFocus?: boolean;
  /**
   * Set where the pane reaches the window's bottom edge and keeps clear of
   * the keyboard itself, as Home does. Beside a page the page's surface
   * already keeps it clear.
   */
  readonly avoidKeyboard: boolean;
  readonly blocker: FirstMessageBlocker | null;
  /** The computers a new task could start on; absent while there is only one. */
  readonly computers?: FirstMessageComputers | undefined;
  /** What scrolls above the composer: the invitation and its notices. */
  readonly children: ReactNode;
  /** The draft store and key backing this first message, so dictation saves durably. */
  readonly draft?: { readonly drafts: ThreadDraftStore; readonly key: string } | undefined;
  readonly held: boolean;
  readonly execution: FirstMessageExecution;
  /** Where the references an `@` offers come from; none before the computer has answered. */
  readonly hostClient: HostClient | null;
  /** Whether files can be added: not while nothing can upload them. */
  readonly attach?: boolean;
  readonly inputRef: RefObject<ComposerEditorHandle | null>;
  readonly onChangeText: (text: string) => void;
  readonly onEditorFocus?: (() => void) | undefined;
  readonly onChooseAI: (pickerAttemptId?: string, conversation?: boolean) => void;
  /** Offer ways to begin and let Home select the right computer when one is picked. */
  readonly onPickStarter?: ((starter: TaskStarter) => void) | undefined;
  readonly sendLabel?: string;
  readonly onSend: (selection: ExecutionSelection | null, committedText?: string) => void;
  /** What stands first on the stage, above the invitation: a notice the person must see. */
  readonly pinned?: ReactNode;
  /** What scrolls is a list read from the top, rather than an invitation in the middle of the room. */
  readonly list?: boolean;
  readonly reconnecting?: boolean | undefined;
  readonly resourcesLoaded?: boolean | undefined;
  readonly resourcesUnreadable?: boolean | undefined;
  /** The scrolling content's own pull to refresh. */
  readonly refreshControl?: ReactElement<RefreshControlProps> | undefined;
  /** The scrolling content, for going back to its start. */
  readonly scrollRef?: Ref<ScrollViewInstance> | undefined;
  /** A root's own composer, keeping room in its row for the tab dock (`ComposerDockLayout`). */
  readonly tabDock?: boolean;
  /**
   * The places this message includes, and the ones it could: `+`, `@` and the
   * places sheet put them on it, and each can be taken off. None before the
   * computer has answered.
   */
  readonly places?: DraftPlaces | null;
  readonly placeholder: string;
  readonly quote: ThreadDraftQuote | null;
  readonly onRemoveQuote: () => void;
  /** Attachment identities in this phone's shared, saved draft. */
  readonly savedAttachmentKeys: readonly string[];
  readonly selectionLabel: string;
  readonly sending: boolean;
  readonly staged: DraftAttachments;
  readonly text: string;
  /**
   * The room above the content: the status bar's inset where a navigation
   * bar with no row lies over the pane. Under a bar with a row the stack
   * already lays the pane out below it, and beside a page there is none.
   */
  readonly topInset?: number | undefined;
  /** The message is sent: what scrolls is the task it starts, not the invitation. */
  readonly started?: boolean;
  /** Home's composer: with nothing written, its circle starts Voice. */
  readonly voice?: boolean;
  /** Whose dismissals of a usage-limit line apply here. */
  readonly usageScope: { readonly deploymentId: string; readonly userId: string };
}): ReactNode {
  const stage = useHomeStage();
  const stacked = useStackedLayout();
  const { blocker, held, sending, staged } = props;
  const places = props.places ?? null;
  const [sheetOpen, setSheetOpen] = useState(false);
  const [dictationError, setDictationError] = useState<string | null>(null);
  const speech = useComposerDictation({
    deploymentId: props.usageScope.deploymentId,
    draftKey: props.draft?.key ?? "new-task",
    drafts: props.draft?.drafts,
    inactive: held || props.started === true,
    inputRef: props.inputRef,
    onCommitFallback: props.onChangeText,
    text: props.text,
    userId: props.usageScope.userId,
  });
  const { dictating, displayedText, owner, voiceOn } = speech;
  const selection = props.execution.selection ?? props.execution.blocked;
  const placement =
    selection === null ? null : placementForSelection(props.execution.placements, selection);
  const model =
    placement?.models.find(
      (m) =>
        m.providerId === selection?.modelSelection.providerId &&
        m.modelId === selection.modelSelection.modelId,
    ) ?? null;
  const written =
    displayedText.trim() !== "" || staged.items.length > 0 || (places?.chosen ?? 0) > 0;
  // What the message carries besides its words, out of sight while the bar rests: its files,
  // its places and the message it answers.
  const carried = staged.items.length + (places?.chosen ?? 0) + (props.quote === null ? 0 : 1);
  // A quote alone is a reference, not a message: the durable record refuses
  // one, so Send waits for words or a file to go with it. When the only thing
  // missing is which AI to start on, Send asks that rather than standing dead.
  const actionable = written && !held && !sending && (blocker === null || blocker.choose);
  const canSend =
    actionable || (dictating && !held && !sending && (blocker === null || blocker.choose));
  const voiceReady = useVoiceAvailable() && props.voice === true;

  // Only the outcome of the picker opened by this Send may finish it. A later
  // preference update, including one from another screen or device, cannot.
  const inView = usePaneInView();
  const focused = useIsFocused() && inView;
  const menu = useComposerMenu(focused);
  // Out of view, the field lets go of the keyboard: nothing is typed where it
  // cannot be seen.
  const { inputRef } = props;
  useEffect(() => {
    if (!inView) inputRef.current?.blur();
  }, [inView, inputRef]);
  const pickerAttempt = useRef<string | null>(null);
  const readySelection = useRef<ExecutionSelection | null>(null);
  const attemptedContent = useRef<string | null>(null);
  const attemptedSavedAttachments = useRef<string | null>(null);
  const attemptedStagedAttachments = useRef<string | null>(null);
  const [pendingSelection, setPendingSelection] = useState<ExecutionSelection | null>(null);
  const stagedKeys = JSON.stringify(staged.items.map(attachmentKey));
  const savedKeys = JSON.stringify(props.savedAttachmentKeys);
  const content = JSON.stringify([
    props.text,
    props.quote?.messageId ?? null,
    stagedKeys,
    places?.shown.map((place) => [place.key, place.url]) ?? [],
  ]);
  useEffect(() => {
    if (attemptedContent.current === null) return;
    const savedChanged =
      savedKeys !== attemptedSavedAttachments.current &&
      savedKeys !== attemptedStagedAttachments.current;
    if (attemptedContent.current === content && !savedChanged) return;
    if (pickerAttempt.current !== null) {
      cancelFirstMessagePickerAttempt(pickerAttempt.current);
      pickerAttempt.current = null;
    }
    attemptedContent.current = null;
    attemptedSavedAttachments.current = null;
    attemptedStagedAttachments.current = null;
    readySelection.current = null;
    setPendingSelection(null);
  }, [content, savedKeys]);
  useEffect(() => {
    if (pendingSelection === null || blocker === null || blocker.choose) return;
    attemptedContent.current = null;
    attemptedSavedAttachments.current = null;
    attemptedStagedAttachments.current = null;
    readySelection.current = null;
    setPendingSelection(null);
  }, [blocker, pendingSelection]);
  const readyToSend =
    focused &&
    pendingSelection !== null &&
    actionable &&
    (blocker === null || blocker.choose) &&
    staged.items.every((item) => draftAttachmentPart(item) !== null) &&
    !(places?.reading ?? false);
  const { onSend } = props;
  useEffect(() => {
    const selection = readySelection.current;
    if (!readyToSend || selection === null) return;
    attemptedContent.current = null;
    attemptedSavedAttachments.current = null;
    attemptedStagedAttachments.current = null;
    readySelection.current = null;
    setPendingSelection(null);
    onSend(selection);
  }, [onSend, readyToSend]);
  useEffect(
    () => () => {
      if (pickerAttempt.current !== null) {
        cancelFirstMessagePickerAttempt(pickerAttempt.current);
        pickerAttempt.current = null;
      }
      readySelection.current = null;
      attemptedContent.current = null;
      attemptedSavedAttachments.current = null;
      attemptedStagedAttachments.current = null;
    },
    [],
  );
  const withdrawSend = (): void => {
    if (pickerAttempt.current !== null) {
      cancelFirstMessagePickerAttempt(pickerAttempt.current);
      pickerAttempt.current = null;
    }
    readySelection.current = null;
    attemptedContent.current = null;
    attemptedSavedAttachments.current = null;
    attemptedStagedAttachments.current = null;
    setPendingSelection(null);
  };
  const chooseThenSend = (committedText?: string): void => {
    withdrawSend();
    const attempt = beginFirstMessagePickerAttempt();
    pickerAttempt.current = attempt.id;
    attemptedContent.current =
      committedText === undefined
        ? content
        : JSON.stringify([
            committedText,
            props.quote?.messageId ?? null,
            stagedKeys,
            places?.shown.map((place) => [place.key, place.url]) ?? [],
          ]);
    attemptedSavedAttachments.current = savedKeys;
    attemptedStagedAttachments.current = stagedKeys;
    void attempt.result.then((selection) => {
      if (pickerAttempt.current !== attempt.id) return;
      pickerAttempt.current = null;
      readySelection.current = selection;
      if (selection === null) {
        attemptedContent.current = null;
        attemptedSavedAttachments.current = null;
        attemptedStagedAttachments.current = null;
      }
      setPendingSelection(selection);
    });
    props.onChooseAI(attempt.id);
  };
  const latestSubmit = useRef({
    attachments: staged.items.length,
    blocked: held || sending || (blocker !== null && !blocker.choose),
    choose: blocker?.choose === true,
    chooseThenSend,
    onSend: props.onSend,
    places: places?.chosen ?? 0,
    text: props.text,
  });
  latestSubmit.current = {
    attachments: staged.items.length,
    blocked: held || sending || (blocker !== null && !blocker.choose),
    choose: blocker?.choose === true,
    chooseThenSend,
    onSend: props.onSend,
    places: places?.chosen ?? 0,
    text: props.text,
  };
  const finishingSend = useRef(false);
  const submit = (): void => {
    if (!dictating) {
      if (blocker?.choose === true) chooseThenSend();
      else props.onSend(null);
      return;
    }
    if (finishingSend.current) return;
    finishingSend.current = true;
    void (async () => {
      try {
        const result = await speech.finishForSend();
        if (result.kind === "abort") return;
        const committedText = result.kind === "committed" ? result.text : undefined;
        const latest = latestSubmit.current;
        const hasContent =
          (committedText ?? latest.text).trim() !== "" ||
          latest.attachments > 0 ||
          latest.places > 0;
        if (!hasContent || !speech.visible.current || latest.blocked) return;
        if (latest.choose) latest.chooseThenSend(committedText);
        else latest.onSend(null, committedText);
      } finally {
        finishingSend.current = false;
      }
    })();
  };
  const changeText = (text: string): void => {
    withdrawSend();
    speech.syncDraftText(text);
    props.onChangeText(text);
    speech.release();
  };
  const chooseManually = (): void => {
    withdrawSend();
    props.onChooseAI();
  };
  const computerChoices =
    props.computers === undefined ? null : computerOptions(props.computers.choice);
  // Media first, then the places the message can carry, then where and on which AI it starts.
  const menuSections: readonly NativeMenuSection[] = [
    props.attach === false
      ? []
      : [
          {
            disabled: held,
            icon: "photo",
            id: "attach-photo",
            label: "Photo Library…",
            onPress: () => void staged.pick("photo"),
          },
          {
            disabled: held,
            icon: "paperclip",
            id: "attach-file",
            label: "Choose File…",
            onPress: () => void staged.pick("file"),
          },
        ],
    placeMenuOptions(places, () => setSheetOpen(true), held),
    computerChoices ?? [],
    [{ icon: "gearshape", id: "model", label: "Choose AI…", onPress: chooseManually }],
  ];
  const shelf = useComposerShelf({ places, quote: props.quote, sending, staged });
  const firstPlace = places?.shown[0];
  const [caret, setCaret] = useState(props.text.length);
  const field = useDockFocus(props.tabDock === true && focused, props.inputRef);
  const fieldFocused = field.focused;
  const referenceQuery =
    fieldFocused && !dictating && !held ? activeReferenceQuery(displayedText, caret) : null;
  // The bar opens only while it is in use, never for what it holds: at rest it is the capsule,
  // with the draft's first line in it and the `+` counting what else it carries. A page it
  // picked up by itself is only its mark in the capsule's lane. What it carries opens it, without
  // the field or the keyboard, only while that has something to say: a file still uploading, or
  // a reason it cannot go (a failed upload, a file waiting for the connection, a place that could
  // not be added). Its shelf says so, and the bar rests again once it is settled.
  // The same for a written message its AI cannot take as chosen: the bar opens on the choice that
  // has to change, with the reason beside it, rather than resting on a Send that cannot be pressed.
  const blockedDraft = written && blocker !== null && !blocker.choose && !blocker.checking;
  const open =
    fieldFocused ||
    dictating ||
    sheetOpen ||
    menu.held ||
    shelfNeedsAttention(shelf) ||
    blockedDraft;
  const room = useComposerRoom(props.tabDock === true, focused && open);
  const holds = written || props.quote !== null;
  const auto = firstPlace?.auto === true ? firstPlace : null;
  const pickStarter = (starter: TaskStarter): void => {
    props.onPickStarter?.(starter);
    changeText(starter.text);
    props.inputRef.current?.focus();
  };
  // At an accessibility text size the ways to begin are rows that scroll with
  // the stage: in the dock they would stand over most of the screen.
  const starterList =
    props.onPickStarter && props.hostClient ? (
      <FirstMessageStarters
        centered={stage.centered}
        hostClient={props.hostClient}
        onPick={pickStarter}
        page={auto !== null}
        stacked={stacked}
        visible={!open && !holds && !held && !props.started}
      />
    ) : null;
  const topInset = props.topInset ?? 0;
  const paddingTop = topInset + (props.started || props.list ? space[8] : space[12]);
  // The stage's own height, the pane's less what stands over it, sizes the question.
  const [paneHeight, setPaneHeight] = useState(0);
  const measurePane = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.height;
    setPaneHeight((current) => (current === next ? current : next));
  }, []);

  // The microphone stands in the capsule at rest and beside Send while writing, wherever this
  // phone can dictate.
  const micShown = !dictating && !voiceOn && dictationView(speech.snapshot, owner).visible;
  // The circle after it: Voice with nothing written where Voice exists, else Send. At rest an
  // empty bar has nothing to send, and on a root the circle stands only where the capsule keeps
  // room for its words beside the dock.
  const circle: "voice" | "send" | null = dictating
    ? null
    : voiceReady && !written
      ? "voice"
      : open || written
        ? "send"
        : null;
  // Reserve the resting controls before the device and account answer. A late Voice
  // button must not displace the microphone into the area offered for typing.
  const micSlot = micShown || (!voiceOn && speech.snapshot.availability === null);
  const circleFits = open || props.tabDock !== true || room.fits(micSlot ? 2 : 1);
  const shownCircle = circleFits ? circle : null;
  const voiceAttached = use(VoiceContext) !== null;
  const waitingForVoice =
    !open &&
    props.voice === true &&
    circleFits &&
    circle === null &&
    (!voiceAttached || props.hostClient === null || blocker?.checking === true);
  const holdForMenu = (): void => {
    if (open) menu.hold();
  };
  const away = props.computers?.away ?? null;

  const executionPending =
    props.execution.blocked !== null &&
    isPlacementPending({
      placement: props.execution.blockedPlacement ?? placement,
      reconnecting: props.reconnecting,
      resourcesLoaded:
        props.resourcesLoaded ??
        (props.execution.placements.length > 0 || props.blocker?.checking !== true),
      resourcesUnreadable: props.resourcesUnreadable,
      selectionEnvironmentId: props.execution.blocked.environmentId,
    });
  const pills = (
    <ComposerPills
      accessMode={props.execution.accessMode}
      accessModes={placement?.accessModes ?? null}
      disabledReason={held || sending ? "Wait for the current change to finish." : null}
      blockedReason={
        props.execution.accessReason ??
        (props.execution.blocked === null || executionPending ? null : props.blocker?.reason)
      }
      pending={executionPending}
      driverKind={placement?.driverKind}
      engineName={
        placement?.engineName ??
        (selection === null
          ? "Choose an agent"
          : executionPending
            ? "Getting ready"
            : "Agent unavailable")
      }
      model={model}
      modelLabel={props.selectionLabel}
      modelOptions={selection?.modelSelection.options ?? {}}
      onOpenModel={chooseManually}
      onPresent={noop}
    />
  );

  return (
    <ComposerDockLayout
      avoidKeyboard={props.avoidKeyboard}
      tabDock={props.tabDock === true}
      dock={
        <>
          <UsageNotice
            notice={usageLimitNotice({
              placements: props.execution.placements,
              scope: props.usageScope,
              selection: props.execution.selection,
            })}
            onOpen={chooseManually}
          />
          {blocker === null ? null : (
            <AppText role="caption" style={styles.reason} tone="muted">
              {blocker.reason}
            </AppText>
          )}
          {referenceQuery === null || props.hostClient === null ? null : (
            <ComposerReferencePicker
              hostClient={props.hostClient}
              onPick={(row) => {
                if (row.kind === "place") {
                  clearReference(props.inputRef.current, referenceQuery, caret);
                  places?.add([row.place]);
                } else insertReference(props.inputRef.current, referenceQuery, caret, row.markdown);
              }}
              sections={[
                placeReferenceSection(places, referenceQuery.query),
                ...personalReferenceSections(
                  props.hostClient.getSnapshot(),
                  referenceQuery.query,
                  null,
                ),
              ]}
            />
          )}
          {sheetOpen && places !== null ? (
            <PlaceSheet onClose={() => setSheetOpen(false)} places={places} />
          ) : null}
          {dictationError === null ? null : (
            <AppText role="secondary" style={styles.reason} tone="danger">
              {dictationError}
            </AppText>
          )}
          {props.draft === undefined ? null : (
            <DictationRecovery
              deploymentId={props.usageScope.deploymentId}
              draftKey={props.draft.key}
              drafts={props.draft.drafts}
              onError={setDictationError}
              userId={props.usageScope.userId}
            />
          )}
          <DictationStatus
            controller={speech.controller}
            snapshot={speech.snapshot}
            owner={owner}
          />
          <VoiceDock />
          {stacked ? null : starterList}
          <ComposerDockRow>
            <ComposerBar
              restActionCount={Number(micSlot) + Number(shownCircle !== null || waitingForVoice)}
              shelf={
                <ComposerShelf
                  disabled={held}
                  hostClient={props.hostClient}
                  onDismissNotice={() => {
                    staged.dismissNotice();
                    places?.dismissError();
                  }}
                  onRemoveFile={staged.remove}
                  onRemovePlace={(key) => places?.remove(key)}
                  onRemoveReply={props.onRemoveQuote}
                  onRetry={(keys) => {
                    for (const key of keys) staged.retry(key);
                  }}
                  shelf={shelf}
                />
              }
              {...(auto === null
                ? {}
                : { restLeading: <RestMark hostClient={props.hostClient} icon={auto.icon} /> })}
              // An accessory holds the bar open, so the model waits for the bar to open.
              accessory={
                dictating ? (
                  <DictationBar
                    canSend={canSend}
                    controller={speech.controller}
                    onSend={submit}
                    owner={owner}
                    snapshot={speech.snapshot}
                  />
                ) : open ? (
                  <View style={styles.pills}>
                    <View style={styles.modelPill}>{pills}</View>
                    {away === null || computerChoices === null ? null : (
                      <ComputerPill
                        disabledReason={props.computers?.choice.disabledReason ?? null}
                        name={away}
                        onPresent={holdForMenu}
                        onSettle={menu.settle}
                        options={computerChoices}
                      />
                    )}
                  </View>
                ) : undefined
              }
              action={
                <View style={[styles.actions, waitingForVoice && styles.waitingForVoice]}>
                  {micShown ? (
                    <DictationMic
                      controller={speech.controller}
                      snapshot={speech.snapshot}
                      owner={owner}
                      disabled={held || sending || props.started === true}
                      onStart={speech.start}
                    />
                  ) : null}
                  {shownCircle === null ? null : shownCircle === "voice" ? (
                    // With nothing typed the circle is voice where it exists, as in a
                    // thread's own bar, rather than a Send that cannot be pressed.
                    <VoiceMic disabled={held} face="disc" onLine={props.onVoiceLine} />
                  ) : (
                    <ComposerAction
                      // What was sent already shows it is on its way; the circle does not repeat it.
                      busy={false}
                      disabled={!actionable}
                      kind="send"
                      label={
                        sending
                          ? "Sending"
                          : blocker?.choose === true
                            ? "Choose an AI"
                            : (props.sendLabel ?? "Send message")
                      }
                      onPress={submit}
                    />
                  )}
                </View>
              }
              field={
                <ComposerField
                  open={open}
                  {...(fieldFocused && menu.held ? { onTouchStart: menu.settle } : {})}
                  onPress={() => {
                    if (held) menu.settle();
                    else props.inputRef.current?.focus();
                  }}
                  accessibilityLabel="Message"
                  autoFocus={props.autoFocus ?? false}
                  editable={!held}
                  maxImageBytes={attachmentMaxBytes}
                  onBlur={field.onBlur}
                  onChangeText={changeText}
                  onFocus={() => {
                    props.onEditorFocus?.();
                    menu.settle();
                    field.onFocus();
                  }}
                  onPasteImages={(pasted) => void staged.paste(pasted)}
                  draftPasteTarget={staged.pasteTarget}
                  onSelectionChange={(next) => {
                    speech.onSelectionChange(next);
                    setCaret(next.start);
                  }}
                  placeholder={
                    firstPlace === undefined ? props.placeholder : askAbout(firstPlace.kind)
                  }
                  inputRef={props.inputRef}
                  value={props.text}
                />
              }
              leading={
                <View style={styles.leading}>
                  <NativeMenu
                    accessibilityHint={
                      computerChoices === null
                        ? "Attach photos, files, tabs or apps, or choose which AI this starts on"
                        : "Attach photos, files, tabs or apps, or choose which computer and AI this starts on"
                    }
                    accessibilityLabel={
                      !open && carried > 0 ? `Message actions, ${carried} added` : "Message actions"
                    }
                    onPresent={holdForMenu}
                    onSettle={menu.settle}
                    options={menuSections}
                  >
                    <ComposerGlyph count={open ? 0 : carried} icon="plus" />
                  </NativeMenu>
                  {open ? (
                    <Pressable
                      accessibilityHint="Puts a link to a task, automation or computer in your message"
                      accessibilityLabel="Add a reference"
                      accessibilityRole="button"
                      disabled={held}
                      onPress={() => startReference(props.inputRef.current)}
                    >
                      <ComposerGlyph icon="at" muted={held} />
                    </Pressable>
                  ) : null}
                </View>
              }
              shape={open ? "rounded" : "capsule"}
            />
          </ComposerDockRow>
        </>
      }
    >
      {(clearance) => (
        <DockScrollView
          automaticallyAdjustsScrollIndicatorInsets={false}
          contentContainerStyle={[
            styles.content,
            {
              // The stage's own share below the invitation keeps it off the dock.
              paddingBottom: clearance + (props.started ? space[24] : 0),
              paddingLeft: stage.paddingLeft,
              paddingRight: stage.paddingRight,
              // Once sent, it starts where the task's transcript starts.
              paddingTop,
            },
          ]}
          keyboardDismissMode="interactive"
          // The stage keeps its place and its invitation rises with the dock instead.
          keyboardLiftBehavior={props.started ? "always" : "never"}
          keyboardShouldPersistTaps="handled"
          onLayout={measurePane}
          onTouchStart={menu.held ? menu.settle : undefined}
          {...(props.scrollRef === undefined ? {} : { ref: props.scrollRef })}
          refreshControl={props.refreshControl}
          scrollIndicatorInsets={{ bottom: clearance, top: topInset }}
        >
          {props.started ? (
            props.children
          ) : props.list ? (
            <>
              {props.pinned}
              {props.children}
            </>
          ) : (
            <FirstMessageStage
              centered={stage.centered}
              hero={heroSize({
                centered: stage.centered,
                pinned: props.pinned != null,
                room: paneHeight === 0 ? null : paneHeight - paddingTop - clearance,
              })}
              pinned={props.pinned}
              starters={stacked ? starterList : null}
            >
              {props.children}
            </FirstMessageStage>
          )}
        </DockScrollView>
      )}
    </ComposerDockLayout>
  );
}

function noop(): void {}

/**
 * The computer a new task runs on while it is not the main computer, beside the model in the
 * open bar: its name, quiet, and the same choice of computers as the `+` menu's.
 */
function ComputerPill(props: {
  readonly disabledReason: string | null;
  readonly name: string;
  readonly onPresent: () => void;
  readonly onSettle: () => void;
  readonly options: readonly NativeMenuOption[];
}): ReactNode {
  return (
    <NativeMenu
      accessibilityHint="Chooses which computer runs this task"
      accessibilityLabel={`Runs on ${props.name}`}
      disabledReason={props.disabledReason}
      onPresent={props.onPresent}
      onSettle={props.onSettle}
      options={props.options}
      {...computerTouchStyles(props.disabledReason !== null)}
      title="Computer"
    >
      <View style={styles.computerPill} testID="composer-computer">
        <Text
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          style={styles.computerName}
        >
          {props.name}
        </Text>
      </View>
    </NativeMenu>
  );
}

/**
 * The finger's height around the pill. Android's menu trigger is a view inside the menu's own, so
 * the height goes on the trigger, where a touch in it opens the menu; iOS's menu takes its label's
 * size, and a disabled pill is a plain Pressable that takes it whole.
 */
function computerTouchStyles(disabled: boolean): {
  readonly style: StyleProp<ViewStyle>;
  readonly triggerStyle?: StyleProp<ViewStyle>;
} {
  if (disabled || Platform.OS !== "android") return { style: styles.computerTouch };
  return { style: styles.computerMenu, triggerStyle: styles.computerTrigger };
}

/** Below this much room above the dock, the question takes its compact size. */
const roomyStage = 480;

/** The question's size: smaller over a short stage or under a card, larger centred in a wide pane. */
function heroSize(input: {
  readonly centered: boolean;
  readonly pinned: boolean;
  /** The room between the top of the stage and the dock; null before it is measured. */
  readonly room: number | null;
}): HeroSize {
  if (input.pinned || (input.room !== null && input.room < roomyStage)) return "heroCompact";
  return input.centered ? "heroWide" : "hero";
}

/** The share of the room above the invitation, against 1 below it. */
const opticalShare = 0.78;

interface Stage {
  readonly centered: boolean;
  readonly hero: HeroSize;
}

const StageContext = createContext<Stage>({ centered: false, hero: "hero" });

/**
 * The room a first message's invitation stands in, between the top of the
 * pane and the dock. A card pinned at the top takes its place first, and the
 * room left splits evenly around the invitation; without one it splits 0.78 to
 * 1, which reads as centred where the geometric middle reads low.
 *
 * As the keyboard raises the dock, the invitation rises by its share of the
 * room the keyboard took, on the UI thread and without laying anything out
 * again, until the room above it is used up; past that the stage scrolls.
 */
function FirstMessageStage(props: {
  readonly centered: boolean;
  readonly children: ReactNode;
  readonly hero: HeroSize;
  readonly pinned: ReactNode;
  /** Ways to begin drawn as rows that scroll with the stage, under the invitation. */
  readonly starters: ReactNode;
}): ReactNode {
  const pinned = props.pinned != null && props.pinned !== false;
  // The room above grows by this to every 1 below. Each share's least is in the same proportion:
  // the engine counts a least as part of a share before it splits the rest, so only least
  // heights in proportion keep the split exact.
  const grow = pinned ? 1 : opticalShare;
  const leastAbove = grow * stageMinimumBelow;
  const share = grow / (1 + grow);
  // How far the invitation can rise before it meets what is above it.
  const room = useSharedValue(0);
  const measureAbove = useCallback(
    (event: LayoutChangeEvent) => {
      room.value = Math.max(0, event.nativeEvent.layout.height - leastAbove);
    },
    [leastAbove, room],
  );
  const { follow, height, progress, settle } = useDockKeyboard();
  const rise = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: Math.max(
          -room.value,
          dockOffset(follow, height.value, progress.value, settle) * share,
        ),
      },
    ],
  }));
  const { centered, hero } = props;
  const value = useMemo(() => ({ centered, hero }), [centered, hero]);
  return (
    <StageContext value={value}>
      <View style={styles.stage}>
        {props.pinned}
        <View
          onLayout={measureAbove}
          style={[styles.above, { flexGrow: grow, minHeight: leastAbove }]}
          testID="stage-above"
        />
        <Animated.View style={[styles.group, rise]} testID="stage-invitation">
          {props.children}
        </Animated.View>
        <View style={styles.below} testID="stage-below" />
        {props.starters}
      </View>
    </StageContext>
  );
}

/** The large question a first message answers, and a line on where it would run. */
/** Whether the invitation stands centred in a wide pane, as what stands under its question must. */
export function useInvitationCentered(): boolean {
  return use(StageContext).centered;
}

export function FirstMessageInvitation(props: {
  readonly context?: ReactNode;
  readonly title: string;
}): ReactNode {
  const { centered, hero } = use(StageContext);
  return (
    <View style={[styles.invitation, centered && styles.invitationCentered]}>
      <DisplayTitle size={hero} style={centered ? styles.centeredText : undefined}>
        {props.title}
      </DisplayTitle>
      {props.context}
    </View>
  );
}

/**
 * Keep the read mounted while editing. A late result only updates this list,
 * and is ready on blur without another round trip or a render of the editor.
 */
function FirstMessageStarters(props: {
  readonly centered: boolean;
  readonly hostClient: HostClient;
  readonly onPick: (starter: TaskStarter) => void;
  readonly page: boolean;
  readonly stacked: boolean;
  readonly visible: boolean;
}): ReactNode {
  const suggestions = useHomeSuggestions(props.page ? null : props.hostClient);
  // The keyboard can lift the dock before JS receives focus. Remove the buttons
  // from layout and hit testing in the same UI frame that starts the lift.
  const { follow, progress } = useDockKeyboard();
  const atRest = useAnimatedStyle<ViewStyle>(() => ({
    display: follow && progress.value > 0 ? "none" : "flex",
  }));
  if (!props.visible) return null;
  const starters = props.page ? pageStarters : suggestions.starters;
  if (starters.length === 0) return null;
  return (
    <Animated.View style={atRest}>
      {props.page && !props.stacked ? (
        <StarterChips centered={props.centered} onPick={props.onPick} starters={starters} />
      ) : (
        <StarterRows
          inStage={props.stacked}
          onDismiss={props.page ? undefined : suggestions.dismiss}
          onPick={props.onPick}
          starters={starters}
        />
      )}
    </Animated.View>
  );
}

/**
 * Ways to begin with the attached page: one row the thumb slides along, or,
 * centred in a wide pane, all of them wrapped.
 */
function StarterChips(props: {
  readonly centered: boolean;
  readonly onPick: (starter: TaskStarter) => void;
  readonly starters: readonly TaskStarter[];
}): ReactNode {
  // The fade at the row's end says it goes on, and is drawn only while it does.
  const [width, setWidth] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  // Each chip is as wide as its words, so a fling comes to rest at a chip's start, read once
  // the chips are laid out: the row's leading edge stays the bar's.
  const starts = useRef<number[]>([]);
  const [snaps, setSnaps] = useState<readonly number[] | null>(null);
  const measureChip = (index: number, event: LayoutChangeEvent): void => {
    starts.current[index] = event.nativeEvent.layout.x;
    const all = Array.from({ length: props.starters.length }, (_, at) => starts.current[at]);
    if (!all.every((x) => x !== undefined)) return;
    setSnaps((current) =>
      current !== null && current.length === all.length && current.every((x, at) => x === all[at])
        ? current
        : [...all],
    );
  };
  const chips = props.starters.map((starter, index) => (
    <Pressable
      accessibilityHint="Puts this in the message field to edit or send"
      accessibilityLabel={`${starter.title}, ${starter.detail}`}
      accessibilityRole="button"
      key={starter.id ?? starter.title}
      onLayout={props.centered ? undefined : (event) => measureChip(index, event)}
      onPress={() => props.onPick(starter)}
      style={({ pressed }) => [styles.chip, pressed && styles.chipPressed]}
    >
      <AppText numberOfLines={1} role="secondaryMedium" tone="soft">
        {starter.title}
      </AppText>
      <AppText numberOfLines={1} role="caption" tone="muted">
        {starter.detail}
      </AppText>
    </Pressable>
  ));
  if (props.centered)
    return (
      <View style={styles.chipsWrapped} testID="starters">
        {chips}
      </View>
    );
  return (
    <View testID="starters">
      <ScrollView
        contentContainerStyle={styles.chipsRow}
        decelerationRate="fast"
        horizontal
        keyboardShouldPersistTaps="handled"
        onContentSizeChange={(next) => setContentWidth(next)}
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        showsHorizontalScrollIndicator={false}
        {...(snaps === null ? {} : { snapToOffsets: snaps })}
      >
        {chips}
      </ScrollView>
      {contentWidth > width + 0.5 ? <View pointerEvents="none" style={styles.chipsFade} /> : null}
    </View>
  );
}

function StarterRows(props: {
  readonly inStage: boolean;
  readonly onDismiss?: ((id: string) => void) | undefined;
  readonly onPick: (starter: TaskStarter) => void;
  readonly starters: readonly TaskStarter[];
}): ReactNode {
  const { onDismiss } = props;
  return (
    <View style={[styles.rows, props.inStage && styles.stageRows]} testID="starters">
      {props.starters.map((starter) => {
        const { id } = starter;
        return (
          <View
            key={id ?? starter.title}
            style={[
              styles.row,
              props.inStage && styles.stageRow,
              starter.featured && material.attention,
            ]}
          >
            <Pressable
              accessibilityHint="Puts this in the message field to edit or send"
              accessibilityLabel={`${starter.title}, ${starter.detail}`}
              accessibilityRole="button"
              onPress={() => props.onPick(starter)}
              style={({ pressed }) => [
                styles.rowPick,
                !props.inStage && styles.dockRowPick,
                pressed && styles.rowPressed,
              ]}
            >
              <AppText
                {...(props.inStage ? {} : { numberOfLines: 1 })}
                role="secondaryMedium"
                tone="soft"
              >
                {starter.title}
              </AppText>
              <AppText {...(props.inStage ? {} : { numberOfLines: 2 })} role="caption" tone="muted">
                {starter.detail}
              </AppText>
            </Pressable>
            {onDismiss === undefined || id === undefined ? null : (
              <Pressable
                accessibilityLabel={`Dismiss ${starter.title}`}
                accessibilityRole="button"
                onPress={() => onDismiss(id)}
                style={({ pressed }) => [
                  styles.rowDismiss,
                  props.inStage && styles.stageRowDismiss,
                  pressed && styles.rowPressed,
                ]}
              >
                <Symbol name="xmark" size={14} tint={color.muted} />
              </Pressable>
            )}
          </View>
        );
      })}
    </View>
  );
}

/** A starter chip's least width: two short lines, so a row of them reads as a row. */
const chipMinWidth = 140;
/** The least room below the invitation, before the dock; the room above keeps its share of it. */
const stageMinimumBelow = space[24];

const styles = StyleSheet.create({
  above: { flexBasis: 0 },
  actions: { flexDirection: "row" },
  waitingForVoice: { paddingRight: touchTarget },
  below: { flexBasis: 0, flexGrow: 1, minHeight: stageMinimumBelow },
  centeredText: { textAlign: "center" },
  computerName: { ...type.caption, color: color.textSoft, fontWeight: "600" },
  computerPill: {
    ...material.control,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    minHeight: pillHeight,
    paddingHorizontal: space[10] - (1 - StyleSheet.hairlineWidth),
  },
  // A finger's height around the pill, as the model's has; the model gives way before it does.
  computerTouch: { flexShrink: 0, justifyContent: "center", maxWidth: 140, minHeight: touchTarget },
  computerMenu: { flexShrink: 0, justifyContent: "center", maxWidth: 140 },
  computerTrigger: { justifyContent: "center", minHeight: touchTarget },
  chip: {
    ...material.plate,
    borderRadius: radius.lg,
    gap: space[2],
    justifyContent: "center",
    minHeight: touchTarget + space[8],
    paddingBottom: space[10],
    paddingHorizontal: space[12],
    paddingTop: space[8],
    minWidth: chipMinWidth,
  },
  chipPressed: material.selected,
  chipsFade: {
    backgroundImage: `linear-gradient(to right, transparent, ${color.background})`,
    bottom: 0,
    position: "absolute",
    right: 0,
    top: 0,
    width: space[24],
  },
  chipsRow: { gap: space[8] },
  chipsWrapped: { flexDirection: "row", flexWrap: "wrap", gap: space[8], justifyContent: "center" },
  content: { flexGrow: 1, gap: space[16] },
  dockRowPick: { flex: 1 },
  group: { gap: space[16] },
  invitation: { alignItems: "flex-start", gap: space[10] },
  invitationCentered: { alignItems: "center" },
  leading: { flexDirection: "row" },
  modelPill: { flexShrink: 1, minWidth: 0 },
  pills: { alignItems: "center", flexDirection: "row", gap: space[6] },
  reason: { paddingHorizontal: space[12] },
  row: {
    ...material.plate,
    alignItems: "center",
    borderRadius: radius.lg,
    flexDirection: "row",
  },
  rowDismiss: {
    alignItems: "center",
    borderRadius: radius.full,
    justifyContent: "center",
    minHeight: touchTarget,
    width: touchTarget,
  },
  rowPick: {
    borderRadius: radius.lg,
    gap: space[2],
    justifyContent: "center",
    minHeight: touchTarget,
    paddingHorizontal: space[12],
    paddingVertical: space[6],
  },
  rowPressed: { backgroundColor: color.surfacePressed },
  rows: { gap: space[6] },
  stage: { flexGrow: 1 },
  stageRow: { alignItems: "stretch", flexDirection: "column", gap: space[2] },
  stageRowDismiss: { alignSelf: "flex-end" },
  stageRows: { paddingBottom: stageMinimumBelow },
});
