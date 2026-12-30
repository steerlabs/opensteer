import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import type { ComposerEditor as Editor } from "./composer-editor.js";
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
  const change = () => {
    const field = plain.current;
    if (!ComposerEditor.here()) return;
    const writing = field !== null && document.activeElement === field;
    if (writing && (field.value !== "" || window.matchMedia("(pointer: coarse)").matches)) return;
    focused.current = writing;
    setEditor(true);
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
      field={plain}
      onFocus={() => (focusTaken.current = true)}
      onLeave={change}
    />
  );
}

function PlainField({
  autoFocus = false,
  className,
  field,
  fieldAttributes,
  onBlur,
  onChange,
  onClick,
  onCompositionStart,
  onFocus,
  onKeyDown,
  onLeave,
  onPaste,
  placeholder,
  readOnly = false,
  value,
}: FieldProps & {
  readonly field: React.RefObject<HTMLTextAreaElement | null>;
  readonly onFocus: () => void;
  readonly onLeave: () => void;
}) {
  useLayoutEffect(() => {
    if (autoFocus && !readOnly) field.current?.focus();
  }, [autoFocus, field, readOnly]);
  return (
    <div className="composer-editor">
      <textarea
        {...fieldAttributes}
        className={["composer-editor__field composer-editor__field--plain", className]
          .filter(Boolean)
          .join(" ")}
        onBlur={() => {
          onBlur?.();
          // Once the press that took the focus away has landed on what it was meant for.
          setTimeout(onLeave, 0);
        }}
        onChange={(event) => onChange(event.target.value, "user")}
        onClick={onClick}
        onCompositionStart={onCompositionStart}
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
        value={value}
      />
    </div>
  );
}
