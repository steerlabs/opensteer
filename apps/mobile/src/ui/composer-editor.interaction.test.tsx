// @vitest-environment happy-dom
import { createId } from "@opensteer/core";
import { act, useState, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import type { NativeComposerState } from "../../modules/composer-editor/index.js";
import { ComposerEditor } from "./composer-editor.js";
import { focusedNativeField } from "./native-field-focus.js";

const bridge = vi.hoisted(() => ({
  props: null as {
    readonly documentJson: string;
    readonly onComposerBlur: () => void;
    readonly onComposerChange: (event: { nativeEvent: NativeComposerState }) => void;
    readonly onComposerFocus: () => void;
    readonly onComposerSelectionChange: (event: { nativeEvent: NativeComposerState }) => void;
  } | null,
  /** The mounted view instance a test hands the field, as Expo's component is. */
  instance: null as null | {
    readonly getNativeRef: () => unknown;
    readonly blur: () => Promise<void>;
  },
}));

vi.mock("react-native", () => ({
  Keyboard: {},
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: {} }));
vi.mock("../../modules/composer-editor/files.js", () => ({ discardPastedImage: vi.fn() }));
vi.mock("../../modules/composer-editor/index.js", () => ({
  NativeComposerEditor: (
    props: NonNullable<typeof bridge.props> & { readonly ref?: { current: unknown } },
  ) => {
    bridge.props = props;
    if (bridge.instance !== null && props.ref) props.ref.current = bridge.instance;
    return null;
  },
  editorFunctions: (instance: unknown) => instance ?? undefined,
  editorHost: (instance: { readonly getNativeRef?: () => unknown } | null) =>
    instance?.getNativeRef?.() ?? null,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("keeps native keystrokes in the draft and only sends document changes the editor needs", () => {
  const editor: RefObject<ComposerEditorHandle | null> = { current: null };
  const write = vi.fn();
  function Field() {
    const [text, setText] = useState("");
    return (
      <ComposerEditor
        accessibilityLabel="Message"
        maxHeight={100}
        onChangeText={(value) => {
          write(value);
          setText(value);
        }}
        paddingVertical={6}
        placeholder="Message"
        ref={editor}
        value={text}
      />
    );
  }

  const root = createRoot(document.createElement("div"));
  const type = (value: string, eventCount: number, generation = 0) => {
    const selection = { start: value.length, end: value.length };
    act(() =>
      bridge.props!.onComposerChange({
        nativeEvent: { value, selection, composing: false, eventCount, generation },
      }),
    );
  };
  const payload = () => bridge.props!.documentJson;
  try {
    act(() => root.render(<Field />));
    const first = payload();
    type("A", 1);
    type("A draft", 2);
    expect(write.mock.calls).toEqual([["A"], ["A draft"]]);
    expect(payload()).toBe(first);
    expect(editor.current?.readSnapshot().text).toBe("A draft");

    const reference = `[Open task](opensteer:${createId("thread")}) `;
    type(reference, 3);
    expect(JSON.parse(payload())).toMatchObject({ tokens: [{ label: "Open task" }] });
    type("", 4);
    expect(JSON.parse(payload())).toMatchObject({ tokens: [] });

    act(() =>
      editor.current?.restore({
        composing: false,
        text: "",
        selection: { start: 0, end: 0 },
        generation: 1,
      }),
    );
    expect(JSON.parse(payload())).toMatchObject({ generation: 1, isNativeEcho: false, value: "" });
    type("Late edit", 5);
    expect(write).not.toHaveBeenCalledWith("Late edit");
  } finally {
    act(() => root.unmount());
    bridge.props = null;
  }
});

it("keeps the draft on the field's words when native edits outrun React's draws", () => {
  const editor: RefObject<ComposerEditorHandle | null> = { current: null };
  const draft = { text: "", writes: 0 };
  let setDraft: (value: string) => void = () => undefined;
  function Field() {
    const [text, setText] = useState("");
    setDraft = (value) => {
      draft.text = value;
      setText(value);
    };
    return (
      <ComposerEditor
        accessibilityLabel="Message"
        maxHeight={100}
        onChangeText={(value) => {
          draft.writes += 1;
          draft.text = value;
          setText(value);
        }}
        paddingVertical={6}
        placeholder="Message"
        ref={editor}
        value={text}
      />
    );
  }

  const root = createRoot(document.createElement("div"));
  const edit = (value: string, eventCount: number, caret = value.length) => ({
    nativeEvent: {
      value,
      selection: { start: caret, end: caret },
      composing: false,
      eventCount,
      generation: 0,
    },
  });
  try {
    act(() => root.render(<Field />));
    act(() => bridge.props!.onComposerChange(edit("hello", 1)));
    // A busy JS thread, as just after the connection is back: a typo and its
    // backspace both arrive before React draws "hellox".
    act(() => {
      const change = bridge.props!.onComposerChange;
      change(edit("hellox", 2));
      change(edit("hello", 3));
    });
    expect(editor.current?.readSnapshot().text).toBe("hello");
    // Send compares the saved draft with the field: they must agree.
    expect(draft.text).toBe("hello");

    // A caret move carries the same words: nothing is written.
    const writes = draft.writes;
    act(() => bridge.props!.onComposerSelectionChange(edit("hello", 4, 2)));
    expect(draft.writes).toBe(writes);

    // Words the parent puts in the draft are what it holds: native reporting them
    // back is no edit, and an edit away from them is.
    act(() => setDraft("hello there"));
    act(() => bridge.props!.onComposerSelectionChange(edit("hello there", 5)));
    expect(draft.writes).toBe(writes);
    act(() => bridge.props!.onComposerChange(edit("hello", 6)));
    expect(draft.text).toBe("hello");
  } finally {
    act(() => root.unmount());
    bridge.props = null;
  }
});

it("tells a tap away which native field holds focus, and lets only that field go", () => {
  const host = { kind: "composer host" };
  const blur = vi.fn(() => Promise.resolve());
  bridge.instance = { getNativeRef: () => host, blur };
  const root = createRoot(document.createElement("div"));
  let mounted = false;
  try {
    act(() =>
      root.render(
        <ComposerEditor
          accessibilityLabel="Message"
          maxHeight={100}
          onChangeText={() => undefined}
          paddingVertical={6}
          placeholder="Message"
          value=""
        />,
      ),
    );
    mounted = true;
    expect(focusedNativeField()).toBeNull();

    act(() => bridge.props!.onComposerFocus());
    const field = focusedNativeField();
    expect(field?.owns(host)).toBe(true);
    expect(field?.owns({ kind: "a row" })).toBe(false);
    field?.release();
    expect(blur).toHaveBeenCalledTimes(1);

    act(() => bridge.props!.onComposerBlur());
    expect(focusedNativeField()).toBeNull();

    // Leaving while focused leaves nothing behind for a later tap to release.
    act(() => bridge.props!.onComposerFocus());
    act(() => root.unmount());
    mounted = false;
    expect(focusedNativeField()).toBeNull();
  } finally {
    if (mounted) act(() => root.unmount());
    bridge.props = null;
    bridge.instance = null;
  }
});
