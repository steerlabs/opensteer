// @vitest-environment happy-dom
import { createId } from "@opensteer/core";
import { act, useState, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import type { NativeComposerState } from "../../modules/composer-editor/index.js";
import { ComposerEditor } from "./composer-editor.js";

const bridge = vi.hoisted(() => ({
  props: null as {
    readonly documentJson: string;
    readonly onComposerChange: (event: { nativeEvent: NativeComposerState }) => void;
  } | null,
}));

vi.mock("react-native", () => ({
  Keyboard: {},
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: {} }));
vi.mock("../../modules/composer-editor/files.js", () => ({ discardPastedImage: vi.fn() }));
vi.mock("../../modules/composer-editor/index.js", () => ({
  NativeComposerEditor: (props: NonNullable<typeof bridge.props>) => {
    bridge.props = props;
    return null;
  },
  editorFunctions: () => undefined,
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
