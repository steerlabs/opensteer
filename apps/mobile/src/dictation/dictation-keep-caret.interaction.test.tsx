// @vitest-environment happy-dom
import { DictationController } from "@opensteer/client/dictation";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import type { DictationEvent, DictationPort } from "@opensteer/protocol/dictation";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { NativeComposerState } from "../../modules/composer-editor/index.js";
import { createThreadDraftStore, newTaskDraftKey } from "../client/thread-drafts.js";
import { useDraftVersion } from "../thread/use-draft-version.js";
import { ComposerEditor } from "../ui/composer-editor.js";
import { useComposerDictation, type ComposerDictation } from "./composer-dictation.js";

const bridge = vi.hoisted(() => ({
  controller: null as DictationController | null,
  props: null as {
    readonly documentJson: string;
    readonly onComposerBlur: () => void;
    readonly onComposerChange: (event: { nativeEvent: NativeComposerState }) => void;
    readonly onComposerFocus: () => void;
    readonly onComposerSelectionChange: (event: { nativeEvent: NativeComposerState }) => void;
  } | null,
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Keyboard: {},
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: {} }));
vi.mock("@react-navigation/native", async () => {
  const { useEffect } = await import("react");
  return {
    useFocusEffect: (effect: () => void | (() => void)) => {
      useEffect(effect, [effect]);
    },
  };
});
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: vi.fn(async () => undefined),
}));
vi.mock("../thread/composer-notice.js", () => ({ ComposerNotice: () => null }));
vi.mock("../ui/pane.js", () => ({ usePaneInView: () => true }));
vi.mock("../voice/use-voice-value.js", () => ({ useVoiceOn: () => false }));
vi.mock("./context.js", () => ({ useDictation: () => bridge.controller! }));
vi.mock("../../modules/composer-editor/files.js", () => ({ discardPastedImage: vi.fn() }));
vi.mock("../../modules/composer-editor/index.js", () => ({
  NativeComposerEditor: (props: NonNullable<typeof bridge.props>) => {
    bridge.props = props;
    return null;
  },
  editorFunctions: () => undefined,
  editorHost: () => null,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class DeferredFilesystem extends MemoryPrivateFilesystem {
  holdWrites = false;
  #pending: (() => void) | null = null;

  override async writeFileAtomic(path: string, content: Uint8Array | string): Promise<void> {
    if (this.holdWrites) {
      await new Promise<void>((resolve) => {
        this.#pending = resolve;
      });
    }
    await super.writeFileAtomic(path, content);
  }

  releaseWrite(): void {
    const resolve = this.#pending;
    this.#pending = null;
    this.holdWrites = false;
    resolve?.();
  }
}

afterEach(() => {
  bridge.controller?.dispose();
  bridge.controller = null;
  bridge.props = null;
});

it("keeps dictated words visible and leaves the caret at their end while the draft saves", async () => {
  const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
  const userId = "usr_0192f4a1-aaaa-4000-8000-00000000000a";
  const draftKey = newTaskDraftKey("home");
  const sessionId = "00000000-0000-4000-8000-000000000001";

  let listener: ((event: DictationEvent) => void) | undefined;
  let seq = 0;
  const port: DictationPort = {
    availability: async () => ({
      available: true,
      locale: "en-US",
      languageName: "English",
      model: "installed",
      microphone: "granted",
    }),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    download: vi.fn(async () => undefined),
    openMicrophoneSettings: vi.fn(async () => undefined),
    subscribe: (receive) => {
      listener = receive;
      return () => {
        listener = undefined;
      };
    },
  };
  const controller = new DictationController({ port, createId: () => sessionId });
  await controller.refresh();
  bridge.controller = controller;

  const files = new DeferredFilesystem();
  const drafts = createThreadDraftStore({
    filePath: "/private/drafts.json",
    now: () => new Date("2026-10-30T12:00:00Z"),
    privateFiles: files,
  });
  await drafts.load();

  let speech!: ComposerDictation;
  function Field() {
    const editorRef = useRef<ComposerEditorHandle | null>(null);
    useDraftVersion(drafts, deploymentId, userId, draftKey);
    const text = drafts.readDraft(deploymentId, userId, draftKey)?.text ?? "";
    speech = useComposerDictation({
      deploymentId,
      draftKey,
      drafts,
      inactive: false,
      inputRef: editorRef,
      text,
      userId,
    });
    return (
      <ComposerEditor
        accessibilityLabel="Message"
        maxHeight={100}
        onChangeText={(next) => {
          speech.syncDraftText(next);
          void drafts.writeDraft(deploymentId, userId, draftKey, next, { debounce: true });
          speech.release();
        }}
        onSelectionChange={speech.onSelectionChange}
        paddingVertical={6}
        placeholder="Ask Opensteer to…"
        ref={editorRef}
        value={text}
      />
    );
  }

  const emit = (
    payload:
      | { type: "listening" }
      | { type: "text"; finalized: string[]; volatile: string[] }
      | { type: "ended"; reason: "completed"; error: null },
  ) => listener?.({ session: sessionId, seq: ++seq, ...payload });
  const nativeDocument = () =>
    JSON.parse(bridge.props!.documentJson) as {
      value: string;
      selection: { start: number; end: number } | null;
    };

  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Field />));
    await act(async () => {
      speech.start();
      emit({ type: "listening" });
      emit({ type: "text", finalized: ["Check my calendar"], volatile: [] });
    });
    expect(nativeDocument()).toMatchObject({
      value: "Check my calendar",
      selection: { start: 17, end: 17 },
    });

    files.holdWrites = true;
    await act(async () => {
      void controller.stop(speech.owner);
      emit({ type: "ended", reason: "completed", error: null });
    });
    const duringSave = nativeDocument();
    const sending = speech.finishForSend();
    const finished = vi.fn();
    void sending.then(finished);
    await act(async () => {});
    expect(finished).not.toHaveBeenCalled();

    await act(async () => {
      files.releaseWrite();
      await drafts.flush();
    });
    const afterSave = nativeDocument();
    await expect(sending).resolves.toEqual({ kind: "committed", text: "Check my calendar" });

    expect(afterSave).toMatchObject({
      value: "Check my calendar",
      selection: { start: 17, end: 17 },
    });
    expect(duringSave).toMatchObject({
      value: "Check my calendar",
      selection: { start: 17, end: 17 },
    });
  } finally {
    await act(async () => root.unmount());
  }
});
