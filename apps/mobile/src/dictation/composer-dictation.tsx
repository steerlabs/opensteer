import {
  dictationLabels,
  dictationView,
  type DictationController,
  type DictationSnapshot,
} from "@opensteer/client/dictation";
import { presentClientIssue, failureSentence } from "@opensteer/client/feedback";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import { useFocusEffect } from "@react-navigation/native";
import { setStringAsync } from "expo-clipboard";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { AccessibilityInfo } from "react-native";
import type { ThreadDraftStore } from "../client/thread-drafts.js";
import { usePaneInView } from "../ui/pane.js";
import { useVoiceOn } from "../voice/use-voice-value.js";
import { useDictation } from "./context.js";
import { ComposerNotice } from "../thread/composer-notice.js";

export interface UseComposerDictationInput {
  readonly deploymentId: string;
  readonly draftKey: string;
  readonly drafts?: ThreadDraftStore | undefined;
  /** True while this composer cannot dictate (archived, hidden field, answering a question, held). */
  readonly inactive: boolean;
  readonly inputRef: RefObject<ComposerEditorHandle | null>;
  /** Used only when no draft store backs the composer (isolated unit tests). */
  readonly onCommitFallback?: ((next: string) => void) | undefined;
  /** The person begins to speak. */
  readonly onStart?: (() => void) | undefined;
  readonly text: string;
  readonly userId: string;
}

export type ComposerDictationSendResult =
  | { readonly kind: "idle" }
  | { readonly kind: "empty" }
  | { readonly kind: "committed"; readonly text: string }
  | { readonly kind: "abort" };

export interface ComposerDictation {
  readonly controller: DictationController;
  readonly dictating: boolean;
  readonly saving: boolean;
  readonly displayedText: string;
  readonly finishForSend: () => Promise<ComposerDictationSendResult>;
  readonly onSelectionChange: (selection: { readonly start: number; readonly end: number }) => void;
  readonly owner: string;
  readonly release: () => void;
  readonly snapshot: DictationSnapshot;
  readonly start: () => void;
  readonly syncDraftText: (text: string) => void;
  readonly visible: RefObject<boolean>;
  readonly voiceOn: boolean;
}

interface PendingCommit {
  readonly owner: string;
  readonly preview: NonNullable<DictationSnapshot["preview"]>;
}

/**
 * Shared dictation lifecycle for every mobile message composer: owns session
 * identity, live preview/restore in the native editor, durable draft commit,
 * accessibility announcements, and stop-before-send finalization.
 */
export function useComposerDictation(input: UseComposerDictationInput): ComposerDictation {
  const { deploymentId, draftKey, drafts, inactive, inputRef, onCommitFallback, text, userId } =
    input;
  const controller = useDictation();
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const instance = useId();
  const owner = JSON.stringify([deploymentId, userId, draftKey, instance]);
  const currentOwner = useRef(owner);
  currentOwner.current = owner;

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const draftText = useRef(text);
  draftText.current = text;
  const selection = useRef({ start: text.length, end: text.length });

  const [pendingCommit, setPendingCommit] = useState<PendingCommit | null>(null);
  const speechView = dictationView(snapshot, owner);
  const preview = speechView.preview;
  const activePreview =
    preview ??
    (pendingCommit?.owner === owner && text !== pendingCommit.preview.text
      ? pendingCommit.preview
      : null);
  const dictating = ["starting", "listening", "finishing"].includes(speechView.phase);
  const saving = pendingCommit?.owner === owner;
  const displayedText = activePreview?.text ?? text;

  const visible = useRef(false);
  const inView = usePaneInView();
  useFocusEffect(
    useCallback(() => {
      if (!inView) return;
      visible.current = true;
      return () => {
        visible.current = false;
        controller.leave(owner);
      };
    }, [controller, inView, owner]),
  );

  // Dictation shows its words in the field without making them the draft or an undo
  // step; when it ends the field returns to the draft, with the words if they were kept.
  const committedSelection = useRef<PendingCommit | null>(null);
  const dictationBase = useRef(selection.current);
  const previewGeneration = useRef<number | null>(null);
  useEffect(() => {
    const editor = inputRef.current;
    if (activePreview) {
      selection.current = activePreview.selection;
      const current = editor?.readSnapshot();
      previewGeneration.current = current?.generation ?? -1;
      if (editor && current) editor.preview({ ...current, composing: false, ...activePreview });
      return;
    }
    if (previewGeneration.current === null) return;
    const expectedGeneration = previewGeneration.current;
    previewGeneration.current = null;
    const committed = committedSelection.current;
    committedSelection.current = null;
    const next = draftText.current;
    const at =
      committed?.owner === owner && committed.preview.text === next
        ? committed.preview.selection
        : dictationBase.current;
    const restored = { start: Math.min(at.start, next.length), end: Math.min(at.end, next.length) };
    selection.current = restored;
    if (editor === null) return;
    const current = editor.readSnapshot();
    // A parent reset (such as emptying the field on Send) already replaced the field.
    if (expectedGeneration !== -1 && current.generation !== expectedGeneration) return;
    editor.restore({
      composing: false,
      generation: current.generation,
      selection: restored,
      text: next,
    });
  }, [activePreview?.text]);

  useEffect(() => {
    if (inactive) controller.leave(owner);
  }, [controller, inactive, owner]);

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
  const start = (): void => {
    if (voiceOn) return;
    input.onStart?.();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const target = drafts?.captureEdit(deploymentId, userId, draftKey) ?? null;
    dictationSave.current = null;
    let readText = "";
    controller.start({
      owner,
      read: () => {
        dictationBase.current = selection.current;
        readText =
          drafts !== undefined
            ? (drafts.readDraft(deploymentId, userId, draftKey)?.text ?? "")
            : draftText.current;
        return { text: readText, selection: selection.current };
      },
      commit: (next, caret, transcript) => {
        selection.current = caret;
        const pending: PendingCommit = { owner, preview: { text: next, selection: caret } };
        if (mounted.current && currentOwner.current === owner) committedSelection.current = pending;
        if (drafts !== undefined && target !== null) {
          const save = drafts.keepDictation(target, readText, next, transcript);
          dictationSave.current = save;
          if (mounted.current && currentOwner.current === owner) {
            setPendingCommit(pending);
            const clear = () => {
              if (mounted.current)
                setPendingCommit((current) => (current === pending ? null : current));
            };
            void save.then(clear, clear);
          }
        } else {
          draftText.current = next;
          onCommitFallback?.(next);
          dictationSave.current = Promise.resolve(true);
        }
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      },
    });
  };

  const release = (): void => {
    committedSelection.current = null;
    previewGeneration.current = null;
    setPendingCommit(null);
    controller.release(owner);
  };

  const finishForSend = async (): Promise<ComposerDictationSendResult> => {
    const generation = inputRef.current?.readSnapshot().generation;
    const result = dictating ? await controller.stop(owner) : ({ kind: "idle" } as const);
    if (result.kind === "failed" || result.kind === "aborted" || !mounted.current)
      return { kind: "abort" };
    if (result.kind !== "committed" && !saving) return result;
    const save = dictationSave.current;
    const current = () =>
      mounted.current &&
      currentOwner.current === owner &&
      visible.current &&
      dictationSave.current === save;
    if (!(await save) || !current()) return { kind: "abort" };
    const kept = result.kind === "committed" ? result.text : displayedText;
    if (drafts && drafts.readDraft(deploymentId, userId, draftKey)?.text !== kept)
      return { kind: "abort" };
    // A correction accepted by the keyboard at Send may still be on its way
    // to React. The live field publishes it to the draft as it is read.
    const editor = inputRef.current;
    if (!editor || generation === undefined) return { kind: "abort" };
    const live = await editor.flushPendingInput(generation).catch(() => null);
    if (!live || live.composing || !current()) return { kind: "abort" };
    return { kind: "committed", text: live.text };
  };

  return {
    controller,
    dictating,
    saving,
    displayedText,
    finishForSend,
    onSelectionChange: (next) => {
      selection.current = next;
    },
    owner,
    release,
    snapshot,
    start,
    syncDraftText: (next) => {
      draftText.current = next;
    },
    visible,
    voiceOn,
  };
}

/** Recovery notice shown when dictated text was kept separately because the draft could not merge it. */
export function DictationRecovery(props: {
  readonly deploymentId: string;
  readonly draftKey: string;
  readonly drafts: ThreadDraftStore;
  readonly onError: (message: string | null) => void;
  readonly userId: string;
}): ReactNode {
  const { deploymentId, draftKey, drafts, onError, userId } = props;
  const dictated = drafts.readDictatedText(deploymentId, userId, draftKey);
  if (dictated === null) return null;
  return (
    <ComposerNotice
      action={{
        label: "Copy",
        accessibilityLabel: "Copy dictated text",
        onPress: () => {
          onError(null);
          void setStringAsync(dictated.text).catch(() =>
            onError(presentClientIssue({ code: "rejected", action: "copy dictated text" }).title),
          );
        },
      }}
      closeLabel="Discard dictated text"
      onClose={() => {
        onError(null);
        void drafts
          .discardDictatedText(deploymentId, userId, draftKey)
          .catch(() => onError(presentClientIssue({ code: "draft-unsaved" }).title));
      }}
      tone="waiting"
    >
      {failureSentence(
        presentClientIssue({
          code: "dictation-recovered",
          ...(dictated.unsaved ? { reason: "unsaved" } : {}),
        }),
      )}
    </ComposerNotice>
  );
}
