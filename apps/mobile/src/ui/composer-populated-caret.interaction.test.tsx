// @vitest-environment happy-dom
import type { ComposerEditorHandle, ComposerSelection } from "@opensteer/client/references";
import { act, useState, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { NativeComposerState } from "../../modules/composer-editor/index.js";
import { ComposerEditor } from "./composer-editor.js";

const bridge = vi.hoisted(() => ({
  props: null as {
    readonly documentJson: string;
    readonly onComposerBlur: () => void;
    readonly onComposerChange: (event: { nativeEvent: NativeComposerState }) => void;
    readonly onComposerFocus: () => void;
    readonly onComposerSelectionChange: (event: { nativeEvent: NativeComposerState }) => void;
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
  editorHost: () => null,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("moves the caret to the end when external text populates or replaces the field", () => {
  const editor: RefObject<ComposerEditorHandle | null> = { current: null };
  const selections: ComposerSelection[] = [];
  let setDraft: (value: string) => void = () => undefined;

  function Field() {
    const [text, setText] = useState("");
    setDraft = setText;
    return (
      <ComposerEditor
        accessibilityLabel="Message"
        maxHeight={100}
        onChangeText={setText}
        onSelectionChange={(next) => selections.push(next)}
        paddingVertical={6}
        placeholder="Ask Opensteer to…"
        ref={editor}
        value={text}
      />
    );
  }

  const nativeDocument = () =>
    JSON.parse(bridge.props!.documentJson) as {
      value: string;
      selection: ComposerSelection | null;
    };

  const root = createRoot(document.createElement("div"));
  try {
    act(() => root.render(<Field />));
    act(() => setDraft("Draft a friendly reply"));
    expect(nativeDocument()).toMatchObject({
      value: "Draft a friendly reply",
      selection: { start: 22, end: 22 },
    });
    expect(selections.at(-1)).toEqual({ start: 22, end: 22 });

    // Send clears the field and resets selection to 0; restoring a waiting or failed draft later
    // must still place the caret at the end so typing or dictating appends to it.
    act(() => {
      editor.current?.restore({
        composing: false,
        generation: 1,
        selection: { start: 0, end: 0 },
        text: "",
      });
      setDraft("");
    });
    act(() => setDraft("Book dentist Tuesday"));
    expect(nativeDocument()).toMatchObject({
      value: "Book dentist Tuesday",
      selection: { start: 20, end: 20 },
    });
    expect(selections.at(-1)).toEqual({ start: 20, end: 20 });

    // Restoring another message onto an existing draft also puts the caret at the end.
    act(() => setDraft("Plan it\n\nBook dentist Tuesday"));
    expect(nativeDocument()).toMatchObject({
      value: "Plan it\n\nBook dentist Tuesday",
      selection: { start: 29, end: 29 },
    });
    expect(selections.at(-1)).toEqual({ start: 29, end: 29 });
  } finally {
    act(() => root.unmount());
    bridge.props = null;
  }
});
