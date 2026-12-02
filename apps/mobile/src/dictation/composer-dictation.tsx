import {
  dictationLabels,
  dictationView,
  type DictationController,
  type DictationSnapshot,
} from "@opensteer/client/dictation";
import { presentClientIssue } from "@opensteer/client/feedback";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import { useFocusEffect } from "@react-navigation/native";
import { setStringAsync } from "expo-clipboard";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { AccessibilityInfo, Pressable, StyleSheet, View } from "react-native";
import type { ThreadDraftStore } from "../client/thread-drafts.js";
import { space } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { issueLine } from "../ui/client-feedback.js";
import { usePaneInView } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";
import { useVoiceOn } from "../voice/use-voice-value.js";
import { useDictation } from "./context.js";

export interface UseComposerDictationInput {
  readonly deploymentId: string;
  readonly draftKey: string;
  readonly drafts?: ThreadDraftStore | undefined;
  /** True while this composer cannot dictate (archived, hidden field, answering a question, held). */
  readonly inactive: boolean;
  readonly inputRef: RefObject<ComposerEditorHandle | null>;
  /** Used only when no draft store backs the composer (isolated unit tests). */
  readonly onCommitFallback?: ((next: string) => void) | undefined;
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

  const speechView = dictationView(snapshot, owner);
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
        controller.leave(owner);
      };
    }, [controller, inView, owner]),
  );

  // Dictation shows its words in the field without making them the draft or an undo
  // step; when it ends the field returns to the draft, with the words if they were kept.
  const committedSelection = useRef<{ text: string; start: number; end: number } | null>(null);
  const dictationBase = useRef(selection.current);
  const previewGeneration = useRef<number | null>(null);
  useEffect(() => {
    const editor = inputRef.current;
    if (preview) {
      selection.current = preview.selection;
      const current = editor?.readSnapshot();
      previewGeneration.current = current?.generation ?? -1;
      if (editor && current) editor.preview({ ...current, composing: false, ...preview });
      return;
    }
    if (previewGeneration.current === null) return;
    const expectedGeneration = previewGeneration.current;
    previewGeneration.current = null;
    const committed = committedSelection.current;
    committedSelection.current = null;
    const next = draftText.current;
    const at = committed?.text === next ? committed : dictationBase.current;
    if (editor === null) return;
    const current = editor.readSnapshot();
    // A parent reset (such as emptying the field on Send) already replaced the field.
    if (expectedGeneration !== -1 && current.generation !== expectedGeneration) return;
    editor.restore({
      composing: false,
      generation: current.generation,
      selection: { start: Math.min(at.start, next.length), end: Math.min(at.end, next.length) },
      text: next,
    });
  }, [preview?.text]);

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
        if (mounted.current && currentOwner.current === owner)
          committedSelection.current = { text: next, ...caret };
        if (drafts !== undefined && target !== null) {
          dictationSave.current = drafts.keepDictation(target, readText, next, transcript);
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
    controller.release(owner);
  };

  const finishForSend = async (): Promise<ComposerDictationSendResult> => {
    const result = dictating ? await controller.stop(owner) : ({ kind: "idle" } as const);
    if (result.kind === "failed" || result.kind === "aborted" || !mounted.current)
      return { kind: "abort" };
    if (result.kind === "committed") {
      if (!(await dictationSave.current)) return { kind: "abort" };
      return { kind: "committed", text: result.text };
    }
    return result;
  };

  return {
    controller,
    dictating,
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
    <View style={styles.recovery}>
      <ActionLine
        line={{
          ...issueLine(
            { code: "dictation-recovered", ...(dictated.unsaved ? { reason: "unsaved" } : {}) },
            `dictation:${draftKey}`,
          ),
          link: {
            label: "Copy",
            accessibilityLabel: "Copy dictated text",
            onPress: () => {
              onError(null);
              void setStringAsync(dictated.text).catch(() =>
                onError(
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
          onError(null);
          void drafts
            .discardDictatedText(deploymentId, userId, draftKey)
            .catch(() => onError(presentClientIssue({ code: "draft-unsaved" }).title));
        }}
      >
        <AppText role="caption" tone="soft">
          Discard dictated text
        </AppText>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  recovery: { gap: space[4], paddingHorizontal: space[6] },
});
