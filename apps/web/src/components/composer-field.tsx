import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { flushSync } from "react-dom";
import type { ComposerSelection, ComposerSnapshot } from "@opensteer/client/references";
import type { ComposerEditor as Editor, ComposerEditorControl } from "./composer-editor.js";
import { later } from "./later.js";
import "../styles/composer-editor.css";

const ComposerEditor = later(async () => (await import("./composer-editor.js")).ComposerEditor);

type FieldProps = ComponentProps<typeof Editor>;

/**
 * The field a message is written in. The editor is a fifth of the code a first visit would wait
 * for, so until it is here a plain field of the same shape takes the words, and sends them. The two
 * change places only where nobody notices: never under words being written, nor under a phone's
 * keyboard, which would close.
 */
export function ComposerField(props: FieldProps) {
  const [editor, setEditor] = useState(ComposerEditor.here);
  const plain = useRef<HTMLTextAreaElement | null>(null);
  /** The focus the plain field was asked to take is taken once; after that it is the person's. */
  const focusTaken = useRef(false);
  const focused = useRef(false);
  /** Dictation shows words the draft does not have: the editor would not show them. */
  const previewing = useRef(false);
  /** An input method holds a word the field does not have yet: it would go with the field. */
  const composing = useRef(false);
  const change = () => {
    const field = plain.current;
    if (!ComposerEditor.here() || previewing.current || composing.current) return;
    const writing = field !== null && document.activeElement === field;
    if (writing && (field.value !== "" || window.matchMedia("(pointer: coarse)").matches)) return;
    focused.current = writing;
    // At once, with what was just read: React would draw it a moment later, and by then the person
    // may be in the field and writing, and it would go from under their hands.
    flushSync(() => setEditor(true));
  };
  useEffect(() => {
    if (editor) return;
    let shown = true;
    void ComposerEditor.fetch().then(() => {
      if (shown) change();
    });
    return () => {
      shown = false;
    };
  }, [editor]);
  return editor ? (
    <ComposerEditor
      {...props}
      autoFocus={focused.current || (props.autoFocus === true && !focusTaken.current)}
    />
  ) : (
    <PlainField
      {...props}
      composing={composing}
      field={plain}
      onFocus={() => (focusTaken.current = true)}
      onLeave={change}
      previewing={previewing}
    />
  );
}

/**
 * The composer drives this field as it does the editor: it takes focus, reads and replaces words,
 * and shows dictation. Only the list of things to mention or run waits for the editor, which draws
 * what is picked from it; an "@" or "/" typed meanwhile is sent as typed.
 */
function PlainField({
  autoFocus = false,
  className,
  composing,
  field,
  fieldAttributes,
  fieldRef,
  onBlur,
  onChange,
  onClick,
  onCompositionStart,
  onFocus,
  onKeyDown,
  onLeave,
  onPaste,
  placeholder,
  previewing,
  readOnly = false,
  ref,
  value,
}: FieldProps & {
  readonly composing: React.RefObject<boolean>;
  readonly field: React.RefObject<HTMLTextAreaElement | null>;
  readonly onFocus: () => void;
  readonly onLeave: () => void;
  readonly previewing: React.RefObject<boolean>;
}) {
  // Focus is taken once: when the field appears, or when it first becomes editable.
  const focusPending = useRef(autoFocus);
  // The editor comes in the same commit, but bare: its classes, its words and its fold in
  // the line follow one by one, and it reads the layout in between.
  useLayoutEffect(() => {
    const standing = field.current;
    return () => {
      if (standing) keepHeightThroughSwap(standing);
    };
  }, [field]);
  useLayoutEffect(() => {
    const input = field.current;
    if (!focusPending.current || readOnly || !input) return;
    focusPending.current = false;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [field, readOnly]);
  useLayoutEffect(() => {
    fieldRef?.(field.current);
    return () => fieldRef?.(null);
  }, [field, fieldRef]);

  /** Dictation's words in place of the draft, for as long as that draft stands. */
  const [preview, setPreview] = useState<{ readonly of: string; readonly text: string } | null>(
    null,
  );
  const previewed = preview?.of === value ? preview.text : null;
  const latest = useRef({ onChange, value });
  latest.current = { onChange, value };
  // The editor may be here since dictation began: it comes in once the words are settled.
  useEffect(() => {
    const settled = previewing.current && previewed === null;
    previewing.current = previewed !== null;
    // After this effect: React cannot draw at once from inside one.
    if (settled) queueMicrotask(onLeave);
  });
  useImperativeHandle(ref, (): ComposerEditorControl => {
    const readSnapshot = (): ComposerSnapshot => {
      const element = field.current;
      const text = element?.value ?? latest.current.value;
      return {
        text,
        selection: {
          start: element?.selectionStart ?? text.length,
          end: element?.selectionEnd ?? text.length,
        },
        generation: 0,
        composing: composing.current,
      };
    };
    const setSelection = ({ start, end }: ComposerSelection) =>
      field.current?.setSelectionRange(start, end);
    // Put into the element at once: the composer reads it, and places the caret, before a render.
    const write = (text: string) => {
      if (field.current) field.current.value = text;
    };
    const show = ({ text, selection }: ComposerSnapshot) => {
      const { value: of } = latest.current;
      setPreview(text === of ? null : { of, text });
      write(text);
      setSelection(selection);
    };
    return {
      focus: () => field.current?.focus(),
      blur: () => field.current?.blur(),
      containsFocus: () => field.current !== null && document.activeElement === field.current,
      readSnapshot,
      replace: ({ start, end }, inserted) => {
        const { text } = readSnapshot();
        const next = text.slice(0, start) + inserted + text.slice(end);
        setPreview(null);
        write(next);
        setSelection({ start: start + inserted.length, end: start + inserted.length });
        latest.current.onChange(next, "api");
      },
      setSelection,
      preview: show,
      restore: show,
      flushPendingInput: () => Promise.resolve(readSnapshot()),
      caretRun: () => null,
      coordsAt: () => null,
    };
  }, [composing, field]);
  // Let the composer handle files without letting the browser open them over the draft.
  const preventFileDrop = (event: React.DragEvent<HTMLTextAreaElement>) => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  };
  return (
    <div className="composer-editor">
      <textarea
        {...fieldAttributes}
        className={["composer-editor__field composer-editor__field--plain", className]
          .filter(Boolean)
          .join(" ")}
        onBlur={() => {
          composing.current = false;
          onBlur?.();
          // Once the press that took the focus away has landed on what it was meant for.
          setTimeout(onLeave, 0);
        }}
        onChange={(event) => {
          setPreview(null);
          onChange(event.target.value, "user");
        }}
        onClick={onClick}
        onCompositionEnd={() => {
          composing.current = false;
          // Given up, it leaves the field empty: the editor may come now.
          setTimeout(onLeave, 0);
        }}
        onCompositionStart={() => {
          composing.current = true;
          onCompositionStart?.();
        }}
        onDragOver={preventFileDrop}
        onDrop={preventFileDrop}
        onFocus={onFocus}
        onKeyDown={(event) => {
          // An input method keeps its own Enter and Backspace.
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (onKeyDown?.(event.nativeEvent)) event.preventDefault();
        }}
        onPaste={(event) => {
          if (onPaste?.(event.nativeEvent)) event.preventDefault();
        }}
        placeholder={placeholder}
        readOnly={readOnly}
        ref={field}
        rows={1}
        value={previewed ?? value}
      />
    </div>
  );
}

/**
 * Keeps the box around a field at its height until what takes the field's place is whole.
 * A box that is lower for a moment lets the list above it grow, the browser moves the
 * list's foot, and it stays moved: at rest every height is the same, so to the list it
 * looks like the reader's own scroll.
 */
function keepHeightThroughSwap(field: HTMLElement): void {
  // The wrappers in between take no part in layout.
  let box = field.parentElement;
  while (box && getComputedStyle(box).display === "contents") box = box.parentElement;
  if (!box) return;
  const held = box;
  const before = held.style.minHeight;
  held.style.minHeight = `${held.getBoundingClientRect().height}px`;
  // Before the next paint, but after the observers of this commit's changes, which fit the
  // line anew: theirs is queued before the second of these.
  queueMicrotask(() =>
    queueMicrotask(() => {
      held.style.minHeight = before;
    }),
  );
}
