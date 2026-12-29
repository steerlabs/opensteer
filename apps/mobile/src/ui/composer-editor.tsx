import { classifyHref } from "@opensteer/core";
import {
  collectComposerTokens,
  hrefIcon,
  replaceComposerRange,
  snapComposerSelection,
  type ComposerEditorHandle,
  type ComposerSelection,
  type ComposerToken,
} from "@opensteer/client/references";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { Keyboard, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { discardPastedImage } from "../../modules/composer-editor/files.js";
import {
  editorFunctions,
  editorHost,
  NativeComposerEditor,
  type NativeComposerEditorRef,
  type NativeComposerState,
  type PastedImages,
} from "../../modules/composer-editor/index.js";
import { color, controlFontScaleLimit, plateFill, type } from "../theme.js";
import { ComposerRevision } from "./composer-editor-revision.js";
import { referenceSymbols } from "./reference-symbols.js";
import type { SFSymbolName } from "./symbol.js";
import { symbolArt } from "./symbol-art.js";
import { nativeFieldBlurred, nativeFieldFocused, type NativeField } from "./native-field-focus.js";

export interface ComposerEditorProps {
  readonly ref?: Ref<ComposerEditorHandle>;
  /** The draft's Markdown source. References in it show as chips; it is what is saved and sent. */
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly onSelectionChange?: (selection: ComposerSelection) => void;
  readonly placeholder: string;
  readonly accessibilityLabel: string;
  readonly editable?: boolean;
  readonly autoFocus?: boolean;
  /** Where pasted and dropped images go; without it they are discarded, as an edit takes none. */
  readonly onPasteImages?: (pasted: PastedImages) => void;
  readonly draftPasteTarget?: string | undefined;
  /** The most one pasted image may hold. */
  readonly maxImageBytes?: number;
  readonly onFocus?: () => void;
  readonly onBlur?: () => void;
  /** Backspace in an empty field, which deletes nothing. */
  readonly onBackspaceWhenEmpty?: () => void;
  /** Space above and below the lines, inside the field. */
  readonly paddingVertical: number;
  /** The field grows line by line to this height, then scrolls inside itself. */
  readonly maxHeight: number;
  readonly style?: StyleProp<ViewStyle>;
}

const theme = JSON.stringify({
  text: color.text,
  placeholder: color.muted,
  tint: color.ember,
  chipText: color.text,
  chipGlyph: color.textSoft,
  chipFill: plateFill,
  chipRim: color.lineControl,
  chipEdge: "rgba(255, 255, 255, 0.07)",
  chipSelectedRim: color.ember,
});

/**
 * The composer's text field: the draft is plain Markdown, and the references in it
 * show as atomic chips that move, select and delete as one character.
 *
 * The field is controlled, but native typing runs ahead of React. Every native
 * event carries a count, and a render that lags it is stamped behind, so native
 * keeps what the person typed rather than taking stale text back
 * (`ComposerRevision`). A `restore` with a newer generation is a parent reset —
 * a sent message leaving the field — and wins over keystrokes it never saw.
 */
export const ComposerEditor = memo(function ComposerEditor(props: ComposerEditorProps): ReactNode {
  const native = useRef<NativeComposerEditorRef>(null);
  const revision = useRef(new ComposerRevision()).current;
  const [, render] = useReducer((tick: number) => tick + 1, 0);
  // A dictation preview shown instead of `value`, which is not the draft and not an undo step.
  const preview = useRef<string | null>(null);
  // A caret the parent placed (an inserted reference, a dictation preview), sent until native moves.
  const requestedSelection = useRef<ComposerSelection | null>({
    start: props.value.length,
    end: props.value.length,
  });
  const latest = useRef<{ text: string; selection: ComposerSelection; composing: boolean }>({
    text: props.value,
    selection: { start: props.value.length, end: props.value.length },
    composing: false,
  });
  // The words the draft holds as far as this field knows: the last it handed to
  // `onChangeText`, or a new `value` the parent committed. Native events are compared
  // with this, not with the drawn `value`: when the JS thread is busy, several
  // events arrive before React draws again, and one that returns the field to the
  // drawn words ("hello", "hellox", "hello") would otherwise never reach the draft,
  // leaving the draft holding words the field no longer shows.
  const published = useRef(props.value);
  useLayoutEffect(() => {
    published.current = props.value;
  }, [props.value]);
  const publish = (value: string): void => {
    published.current = value;
    callbacks.current.onChangeText(value);
  };
  const focused = useRef(false);
  // What a tap away from the field asks of it (`FieldTapAway`), while it holds focus.
  const field = useRef<NativeField>({
    owns: (target) => target !== null && target === editorHost(native.current),
    release: () =>
      void editorFunctions(native.current)
        ?.blur()
        .catch(() => undefined),
  }).current;
  useEffect(() => () => nativeFieldBlurred(field), [field]);
  const [contentHeight, setContentHeight] = useState(0);
  const { fontScale } = useWindowDimensions();
  const scale = Math.min(fontScale, controlFontScaleLimit);
  const lineHeight = type.body.lineHeight * scale;

  const text = preview.current ?? props.value;

  // Tokens advance from the previous text, so removing the space after a chip keeps it a chip.
  const [confirmed, setConfirmed] = useState(() => ({
    text,
    tokens: collectComposerTokens(text, { commitTrailing: true }),
  }));
  let tokens = confirmed.tokens;
  if (confirmed.text !== text) {
    tokens = collectComposerTokens(text, { previous: confirmed.tokens });
    setConfirmed({ text, tokens });
  }

  // Text arriving from outside (a starter, a restored draft, another unplaced parent change)
  // puts the caret at its end, matching initial mount, unless a caller placed it explicitly.
  const externalProbe =
    preview.current === null && text !== latest.current.text ? revision.stamp(text, null) : null;
  const externalText =
    externalProbe !== null &&
    !externalProbe.isNativeEcho &&
    externalProbe.eventCount === revision.eventCount;
  const selection = externalText
    ? { start: text.length, end: text.length }
    : requestedSelection.current;
  const stamp = revision.stamp(text, selection);
  const sentDocument = useRef<{
    readonly json: string;
    readonly generation: number;
    readonly tokens: readonly ComposerToken[];
  }>(undefined);
  const sent = sentDocument.current;
  // Native already has these words and the caret. Send an echo only when
  // native needs chip metadata, including when the last chip is removed.
  const documentJson =
    stamp.isNativeEcho &&
    sent?.generation === stamp.generation &&
    (sent.tokens === tokens || (sent.tokens.length === 0 && tokens.length === 0))
      ? sent.json
      : JSON.stringify({
          value: text,
          selection: stamp.isNativeEcho ? null : selection,
          tokens: tokens.map(nativeToken),
          eventCount: stamp.eventCount,
          isNativeEcho: stamp.isNativeEcho,
          generation: stamp.generation,
        });
  useLayoutEffect(() => {
    // A payload native will apply is what it now holds; a lagging one it will refuse.
    if (
      !stamp.isNativeEcho &&
      stamp.eventCount === revision.eventCount &&
      text !== latest.current.text
    ) {
      const caret = selection ?? { start: text.length, end: text.length };
      latest.current = { text, selection: caret, composing: false };
      if (externalText) {
        requestedSelection.current = caret;
        callbacks.current.onSelectionChange?.(caret);
      }
    }
    revision.settle(stamp, text, selection);
    if (stamp.isNativeEcho || stamp.eventCount === revision.eventCount)
      sentDocument.current = { json: documentJson, generation: stamp.generation, tokens };
  }, [
    documentJson,
    externalText,
    revision,
    selection,
    stamp.eventCount,
    stamp.generation,
    stamp.isNativeEcho,
    text,
    tokens,
  ]);

  const deliver = (state: NativeComposerState): boolean => {
    if (!revision.accept(state)) return false;
    requestedSelection.current = null;
    latest.current = { text: state.value, selection: state.selection, composing: state.composing };
    if (state.value !== (preview.current ?? published.current)) {
      // The person edited what was shown, a preview included: that is now the draft.
      preview.current = null;
      publish(state.value);
    }
    props.onSelectionChange?.(state.selection);
    render();
    return true;
  };

  const show = (shown: string | null, at: ComposerSelection): void => {
    preview.current = shown;
    requestedSelection.current = at;
    latest.current = { text: shown ?? props.value, selection: at, composing: false };
    render();
  };

  const callbacks = useRef({
    deliver,
    onChangeText: props.onChangeText,
    onSelectionChange: props.onSelectionChange,
    show,
    tokens,
  });
  callbacks.current = {
    deliver,
    onChangeText: props.onChangeText,
    onSelectionChange: props.onSelectionChange,
    show,
    tokens,
  };

  useImperativeHandle(
    props.ref,
    (): ComposerEditorHandle => ({
      focus: () =>
        void editorFunctions(native.current)
          ?.focus()
          .catch(() => undefined),
      blur: () =>
        void editorFunctions(native.current)
          ?.blur()
          .catch(() => undefined),
      containsFocus: () => focused.current,
      readSnapshot: () => ({
        ...latest.current,
        generation: revision.generation,
      }),
      replace: (range, insert) => {
        const current = latest.current.text;
        const currentTokens = collectComposerTokens(current, {
          previous: callbacks.current.tokens,
        });
        const next = replaceComposerRange(current, range, insert, currentTokens);
        requestedSelection.current = next.selection;
        latest.current = { text: next.text, selection: next.selection, composing: false };
        publish(next.text);
        callbacks.current.onSelectionChange?.(next.selection);
        render();
      },
      setSelection: (range) => {
        const currentTokens = collectComposerTokens(latest.current.text, {
          previous: callbacks.current.tokens,
        });
        const snapped = snapComposerSelection(latest.current.text, range, currentTokens);
        void editorFunctions(native.current)
          ?.setSelection(snapped.start, snapped.end)
          .catch(() => undefined);
      },
      preview: (next) => callbacks.current.show(next.text, next.selection),
      // `value` is the draft, and the parent has already set it; a newer generation makes
      // this a reset, which native applies over keystrokes it sent before.
      restore: (next) => {
        if (next.generation > revision.generation) revision.adopt(next.generation);
        callbacks.current.show(null, next.selection);
      },
      flushPendingInput: async (generation) => {
        if (generation !== revision.generation) throw new Error("The composer was reset.");
        const state = await editorFunctions(native.current)
          ?.readState()
          .catch(() => undefined);
        if (generation !== revision.generation) throw new Error("The composer was reset.");
        // Native has not applied the latest reset yet: what JS holds is the answer.
        if (state === undefined || state.generation < generation) {
          return { ...latest.current, generation: revision.generation };
        }
        if (state.eventCount < revision.eventCount) {
          return { ...latest.current, generation: revision.generation };
        }
        callbacks.current.deliver(state);
        return { ...latest.current, generation };
      },
    }),
    [revision],
  );

  const typographyJson = useMemo(
    () =>
      JSON.stringify({
        fontSize: type.body.fontSize * scale,
        lineHeight,
        paddingVertical: props.paddingVertical,
      }),
    [lineHeight, props.paddingVertical, scale],
  );

  const minHeight = lineHeight + props.paddingVertical * 2;
  return (
    <NativeComposerEditor
      autoFocus={props.autoFocus ?? false}
      documentJson={documentJson}
      editable={props.editable ?? true}
      label={props.accessibilityLabel}
      maxBytes={props.maxImageBytes ?? 0}
      onComposerBlur={() => {
        focused.current = false;
        nativeFieldBlurred(field);
        props.onBlur?.();
      }}
      onComposerChange={(event) => void deliver(event.nativeEvent)}
      onComposerContentSizeChange={(event) => setContentHeight(event.nativeEvent.height)}
      onComposerEmptyBackspace={() => props.onBackspaceWhenEmpty?.()}
      onComposerFocus={() => {
        focused.current = true;
        nativeFieldFocused(field);
        props.onFocus?.();
      }}
      onComposerPasteImages={(event) => {
        if (props.onPasteImages) props.onPasteImages(event.nativeEvent);
        else for (const image of event.nativeEvent.images) discardPastedImage(image.uri);
      }}
      onComposerSelectionChange={(event) => void deliver(event.nativeEvent)}
      {...(props.draftPasteTarget === undefined ? {} : { pasteTarget: props.draftPasteTarget })}
      placeholder={props.placeholder}
      ref={native}
      style={[
        { height: Math.min(props.maxHeight, Math.max(minHeight, contentHeight)) },
        props.style,
      ]}
      themeJson={theme}
      typographyJson={typographyJson}
    />
  );
});

/**
 * Puts the keyboard away, whichever field holds it; settles once it is down, or soon after if it
 * never says so. React Native's `Keyboard.dismiss` reaches only its own `TextInput`s, so the native
 * composer is let go natively.
 */
export function dismissKeyboard(): Promise<void> {
  Keyboard.dismiss();
  return Promise.race([
    KeyboardController.dismiss(),
    new Promise<void>((resolve) => setTimeout(resolve, keyboardDismissBoundMs)),
  ]);
}

/** Longer than either platform's keyboard animation, so only a keyboard that never reports waits it out. */
const keyboardDismissBoundMs = 700;

const nouns: Readonly<Record<string, string>> = {
  task: "Task",
  run: "Run",
  request: "Request",
  message: "Message",
  automation: "Automation",
  computer: "Computer",
  attachment: "Attachment",
};

/** How a reference reads as a chip, by what it points at. */
function referencePresentation(href: string): {
  readonly symbol: SFSymbolName;
  readonly noun: string;
} {
  const classified = classifyHref(href);
  const kind = classified.kind === "reference" ? classified.reference.kind : null;
  const icon = hrefIcon(href);
  return {
    symbol: referenceSymbols[icon],
    noun: kind === null ? (icon === "image" ? "Image" : "File") : (nouns[kind] ?? "File"),
  };
}

function nativeToken(token: ComposerToken) {
  const presentation = referencePresentation(token.href);
  const label = token.label.trim() || presentation.noun;
  return {
    start: token.start,
    end: token.end,
    source: token.source,
    label,
    symbol: presentation.symbol,
    // Android draws the same strokes the transcript's chip does.
    art: symbolArt[presentation.symbol] ?? "",
    accessibilityLabel: `${presentation.noun}, ${label}`,
  };
}
